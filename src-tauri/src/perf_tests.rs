//! Opt-in, isolated performance evidence. No production profile or clipboard is opened.
//! Run with `cargo test --release --locked --offline perf_tests -- --ignored --nocapture --test-threads=1`.
use std::collections::HashSet;
use std::time::Instant;

use r2d2_sqlite::rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::blob::BlobStore;
use crate::clipboard::classify::Kind;
use crate::db::{self, clips, notes};
use crate::imaging;
use crate::paths::AppPaths;

const RECORDS: usize = 10_000;
const SAMPLES: usize = 50;

fn percentile_ms(samples: &[f64], percentile: usize) -> f64 {
    let mut ordered = samples.to_vec();
    ordered.sort_by(f64::total_cmp);
    ordered[(ordered.len() * percentile).div_ceil(100).saturating_sub(1)]
}

fn distribution(samples: &[f64]) -> Value {
    json!({
        "samples": samples.len(),
        "p50Ms": percentile_ms(samples, 50),
        "p95Ms": percentile_ms(samples, 95),
        "maxMs": samples.iter().copied().fold(0.0, f64::max),
    })
}

fn output(metric: &str, result: Value) {
    println!("PERF_RESULT {}", json!({
        "metric": metric,
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "os": std::env::consts::OS,
        "architecture": std::env::consts::ARCH,
        "logicalProcessors": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "result": result,
    }));
}

fn seed(conn: &mut Connection) -> (usize, usize) {
    let paragraph = "Project planning meeting notes: decisions, owners, follow-up tasks and delivery dates. 서울 회의 메모; 검색 테스트. ";
    let mut text = paragraph.repeat(12);
    // Keep full 1 KiB+ text in every row; do not substitute tiny performance fixtures.
    while text.len() < 1024 { text.push_str(paragraph); }
    let tx = conn.transaction().unwrap();
    let mut clip = tx.prepare(
        "INSERT INTO clips(kind,text,byte_size,hash,source_exe,source_title,created_at,last_used_at)
         VALUES ('text',?1,?2,?3,?4,?5,?6,?6)"
    ).unwrap();
    let mut note = tx.prepare(
        "INSERT INTO notes(doc,content_text,title,content_md,created_at,updated_at,visible,z)
         VALUES (?1,?2,?3,?2,?4,?4,0,?4)"
    ).unwrap();
    let mut first_doc_bytes = 0;
    for index in 0..RECORDS {
        let body = format!("{text}\nUnique token{index:06}; category{:02}", index % 100);
        let title = format!("Project meeting {index:06}");
        let doc = json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": body }] }] }).to_string();
        first_doc_bytes = doc.len();
        clip.execute(params![body, body.len() as i64, format!("t:fixture-{index}"), if index % 2 == 0 { "chrome.exe" } else { "Code.exe" }, title, index as i64]).unwrap();
        note.execute(params![doc, body, title, index as i64]).unwrap();
    }
    drop(clip);
    drop(note);
    tx.commit().unwrap();
    assert_eq!(clips::count(conn).unwrap(), RECORDS as i64);
    let notes_count: i64 = conn.query_row("SELECT count(*) FROM notes", [], |r| r.get(0)).unwrap();
    assert_eq!(notes_count, RECORDS as i64);
    (text.len(), first_doc_bytes)
}

#[test]
#[ignore = "opt-in performance measurement: creates 20,000 isolated 1 KiB+ records and 1080p images"]
fn isolated_search_paging_and_image_pipeline() {
    let dir = tempfile::tempdir().unwrap();
    let paths = AppPaths::at(dir.path().join("performance-profile"));
    paths.ensure().unwrap();
    let pool = db::open(&paths.db).unwrap();
    let mut conn = pool.get().unwrap();
    let seed_started = Instant::now();
    let (text_bytes, doc_bytes) = seed(&mut conn);
    conn.execute_batch("PRAGMA optimize;").unwrap();
    output("fixture", json!({
        "clips": RECORDS, "notes": RECORDS,
        "minimumTextBytes": text_bytes, "sampleDocumentBytes": doc_bytes,
        "seedMs": seed_started.elapsed().as_secs_f64() * 1000.0,
        "schemaVersion": conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(),
        "latestSchemaVersion": db::migrations::latest_version(),
        "sqliteJournalMode": conn.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0)).unwrap(),
        "scope": "Temporary on-disk SQLite profile, production pool configuration, real FTS triggers; synthetic 1 KiB+ multilingual text."
    }));

    for query in ["token009999", "Project meeting", "회의", "chrome category42"] {
        let request = clips::ListQuery { query: Some(query.into()), limit: 50, ..Default::default() };
        let started = Instant::now();
        let first = clips::list(&conn, &request).unwrap();
        let first_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert!(!first.is_empty());
        for _ in 0..5 { std::hint::black_box(clips::list(&conn, &request).unwrap()); }
        let mut samples = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let started = Instant::now();
            std::hint::black_box(clips::list(&conn, &request).unwrap());
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        output("clip-search", json!({
            "query": query, "rowsReturned": first.len(), "limit": 50,
            "firstObservedMs": first_ms,
            "warmed": distribution(&samples), "warmupRuns": 5,
            "targetMs": 50,
            "scope": "Rust SQLite query and row materialization only; first observed is not an OS cold-cache measurement; IPC, debounce and rendering excluded."
        }));
    }

    for query in [None, Some("token009999"), Some("회의")] {
        let (sql, query_plan) = notes::explain_page(&conn, notes::Filter::All, query, notes::Sort::Updated, 0, 50).unwrap();
        output("notes-summary-query-plan", json!({ "query": query, "sql": sql, "plan": query_plan }));
        for _ in 0..5 { std::hint::black_box(notes::page(&conn, notes::Filter::All, query, notes::Sort::Updated, 0, 50).unwrap()); }
        let mut samples = Vec::with_capacity(SAMPLES);
        let mut encoded_bytes = 0;
        for _ in 0..SAMPLES {
            let started = Instant::now();
            let page = notes::page(&conn, notes::Filter::All, query, notes::Sort::Updated, 0, 50).unwrap();
            let encoded = serde_json::to_vec(&page).unwrap();
            encoded_bytes = encoded.len();
            std::hint::black_box(encoded);
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        output("notes-summary-page", json!({
            "query": query, "limit": 50, "responseBytes": encoded_bytes,
            "warmedIncludingSerialization": distribution(&samples),
            "scope": "Rust summary query plus JSON serialization; no WebView rendering or IPC."
        }));
    }

    let started = Instant::now();
    let mut clip_ids = HashSet::new();
    for offset in (0..5000).step_by(200) {
        let rows = clips::list(&conn, &clips::ListQuery { offset, limit: 200, ..Default::default() }).unwrap();
        assert_eq!(rows.len(), 200);
        for row in rows { assert!(clip_ids.insert(row.id)); }
    }
    output("clip-page-traversal", json!({ "rows": clip_ids.len(), "requests": 25, "pageSize": 200, "totalMs": started.elapsed().as_secs_f64() * 1000.0 }));
    assert_eq!(clip_ids.len(), 5000);
    let started = Instant::now();
    let mut note_ids = HashSet::new();
    let mut next = Some(0);
    let mut page_bytes = 0;
    while note_ids.len() < 5000 {
        let page = notes::page(&conn, notes::Filter::All, None, notes::Sort::Updated, next.unwrap(), 200).unwrap();
        page_bytes += serde_json::to_vec(&page).unwrap().len();
        next = page.next_offset;
        for item in page.items { assert!(note_ids.insert(item.id)); }
    }
    output("note-page-traversal", json!({ "rows": note_ids.len(), "requests": 25, "pageSize": 200, "totalResponseBytes": page_bytes, "totalMs": started.elapsed().as_secs_f64() * 1000.0 }));
    assert_eq!(note_ids.len(), 5000);

    let store = BlobStore::new(&paths);
    let base = image::RgbaImage::from_fn(1920, 1080, |x, y| image::Rgba([
        (x.wrapping_mul(13) ^ y.wrapping_mul(7)) as u8,
        ((x / 8).wrapping_add(y / 4)) as u8,
        (x.wrapping_mul(3).wrapping_add(y.wrapping_mul(5))) as u8, 255,
    ]));
    let mut timings = Vec::new();
    for sample in 0..5 {
        let mut image = base.clone();
        image.put_pixel(0, 0, image::Rgba([sample, 20, 30, 255]));
        let dib = imaging::encode_dib(&image); // Simulated clipboard bytes prepared before timing.
        let started = Instant::now();
        let rgba = imaging::decode_dib(&dib).unwrap();
        let decoded = Instant::now();
        let hash = imaging::pixel_hash(&rgba);
        let png = imaging::encode_png(&rgba).unwrap();
        let encoded = Instant::now();
        store.put_original(&hash, &png).unwrap();
        clips::upsert(&conn, &clips::NewClip {
            kind: Some(Kind::Image), blob_hash: Some(&hash), width: Some(1920), height: Some(1080),
            byte_size: png.len() as i64, hash: &format!("i:{hash}"), at: db::now_ms(), ..Default::default()
        }).unwrap();
        let committed = Instant::now();
        store.put_derivatives(&hash, &rgba).unwrap();
        let total_ms = started.elapsed().as_secs_f64() * 1000.0;
        timings.push(total_ms);
        let png_decode_started = Instant::now();
        std::hint::black_box(imaging::decode(&png).unwrap());
        let png_decode_ms = png_decode_started.elapsed().as_secs_f64() * 1000.0;
        output("image-ingest-sample", json!({
            "sample": sample, "width": 1920, "height": 1080, "dibBytes": dib.len(), "pngBytes": png.len(),
            "dibDecodeMs": decoded.duration_since(started).as_secs_f64() * 1000.0,
            "hashAndPngEncodeMs": encoded.duration_since(decoded).as_secs_f64() * 1000.0,
            "originalWriteAndDbMs": committed.duration_since(encoded).as_secs_f64() * 1000.0,
            "toDbCommitMs": committed.duration_since(started).as_secs_f64() * 1000.0,
            "includingDerivativesMs": total_ms, "pngDecodeMs": png_decode_ms,
        }));
    }
    output("image-ingest-summary", json!({
        "includingDerivatives": distribution(&timings), "targetClipboardToDbMs": 200,
        "scope": "Production bounded DIB decode, pixel hash, PNG encode, atomic original write, SQLite upsert and WebP derivatives; clipboard lock, 100 ms event coalescing, queueing and UI omitted. This is not full clipboard-to-visible latency."
    }));
}

#[test]
#[ignore = "opt-in performance measurement: isolated note checkpoint + save + clear sync pipeline"]
fn isolated_note_sync_pipeline() {
    let dir = tempfile::tempdir().unwrap();
    let paths = AppPaths::at(dir.path().join("note-sync-profile"));
    paths.ensure().unwrap();
    let pool = db::open(&paths.db).unwrap();
    let mut conn = pool.get().unwrap();
    let note = notes::create(&conn, &notes::NewNote { title: "초기 회의 메모", at: 1, ..Default::default() }).unwrap();
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let mut blocks = Vec::with_capacity(260);
    for i in 0..240 {
        blocks.push(json!({
            "type": "paragraph",
            "content": [
                { "type": "text", "text": format!("항목 {i:03} — PebbleNote 동기화 성능 측정용 합성 메모 본문입니다. "), "marks": [{ "type": "bold" }] },
                { "type": "text", "text": format!("Project sync benchmark token_{i:04} with link and style."), "marks": [{ "type": "textStyle", "attrs": { "color": "#1a73e8", "fontSize": "14px" } }] }
            ]
        }));
    }
    blocks.push(json!({ "type": "image", "attrs": { "src": format!("http://mmblob.localhost/orig/{hash_a}") } }));
    blocks.push(json!({
        "type": "taskList",
        "content": (0..15).map(|i| json!({
            "type": "taskItem",
            "attrs": { "checked": i % 2 == 0 },
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": format!("체크리스트 작업 {i:02} 검토") }] }]
        })).collect::<Vec<_>>()
    }));
    blocks.push(json!({ "type": "image", "attrs": { "src": format!("http://mmblob.localhost/orig/{hash_b}") } }));

    let build_draft = |rev: u64| {
        let mut content = blocks.clone();
        content[0] = json!({
            "type": "paragraph",
            "content": [{ "type": "text", "text": format!("개정 {rev:03} — 최신 회의 요약 및 동기화 테스트 본문") }]
        });
        let doc = json!({ "type": "doc", "content": content }).to_string();
        let text = format!("개정 {rev:03} — 최신 회의 요약 및 동기화 테스트 본문\n{}", "합성 본문 라인 서울 회의 메모 sync benchmark. ".repeat(180));
        let markdown = format!("# 개정 {rev:03}\n\n{text}\n\n![](http://mmblob.localhost/orig/{hash_a})\n![](http://mmblob.localhost/orig/{hash_b})");
        crate::drafts::Draft {
            version: 1,
            title: format!("동기화 성능 메모 {rev:03}"),
            doc,
            text,
            markdown,
            blobs: vec![hash_a.clone(), hash_b.clone()],
            at: 1_000 + rev as i64,
        }
    };

    crate::drafts::open(&paths, &note, "bench-session").unwrap();
    // Warmup
    for rev in 1..=5u64 {
        let d = build_draft(rev);
        crate::drafts::put(&paths, &note, "bench-session".into(), rev, d.clone()).unwrap();
        let c = notes::Content { doc: &d.doc, text: &d.text, markdown: &d.markdown, blobs: &d.blobs };
        notes::save_revision(&mut conn, note.id, Some(&d.title), &c, 2_000 + rev as i64).unwrap();
        crate::drafts::clear_saved(&paths, note.id, &d.title, &c).unwrap();
    }

    let mut parse_samples = Vec::with_capacity(SAMPLES);
    let mut save_samples = Vec::with_capacity(SAMPLES);
    let mut cycle_samples = Vec::with_capacity(SAMPLES);
    let mut doc_bytes = 0usize;
    for i in 0..SAMPLES {
        let rev = 6 + i as u64;
        let d = build_draft(rev);
        doc_bytes = d.doc.len();

        let t0 = Instant::now();
        let imgs = crate::export::document_images(&d.doc).unwrap();
        parse_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(imgs.len(), 2);

        let t_cycle = Instant::now();
        crate::drafts::put(&paths, &note, "bench-session".into(), rev, d.clone()).unwrap();
        let c = notes::Content { doc: &d.doc, text: &d.text, markdown: &d.markdown, blobs: &d.blobs };
        let t_save = Instant::now();
        notes::save_revision(&mut conn, note.id, Some(&d.title), &c, 2_000 + rev as i64).unwrap();
        save_samples.push(t_save.elapsed().as_secs_f64() * 1000.0);
        crate::drafts::clear_saved(&paths, note.id, &d.title, &c).unwrap();
        cycle_samples.push(t_cycle.elapsed().as_secs_f64() * 1000.0);
    }

    let final_note = notes::get(&conn, note.id).unwrap().unwrap();
    assert_eq!(final_note.title, format!("동기화 성능 메모 {:03}", 5 + SAMPLES));
    let fts_hits: i64 = conn.query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"동기화 성능 메모\"'", [], |r| r.get(0)).unwrap();
    assert_eq!(fts_hits, 1);

    output("note-sync-pipeline", json!({
        "docBytes": doc_bytes,
        "documentImages": distribution(&parse_samples),
        "saveRevision": distribution(&save_samples),
        "fullSyncCycle": distribution(&cycle_samples),
    }));
}
