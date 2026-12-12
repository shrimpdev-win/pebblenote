use image::{AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage};
use sha2::{Digest, Sha256};
use std::io::Cursor;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use crate::error::{AppError, AppResult};

pub const MAX_IMAGE_BYTES: usize = 50 * 1024 * 1024;
/// Supports common multi-monitor captures while bounding an RGBA frame to 128 MB.
pub const MAX_IMAGE_PIXELS: u64 = 32_000_000;
pub const MAX_IMAGE_DIMENSION: u32 = 32_768;
pub const MAX_DECODE_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_GIF_FRAMES: usize = 512;
pub const MAX_GIF_TOTAL_PIXELS: u64 = 128_000_000;
const MAX_CONCURRENT_DECODES: usize = 2;
static DECODING: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());

struct DecodePermit;
impl DecodePermit {
    fn acquire() -> AppResult<Self> {
        let count = DECODING.0.lock().unwrap_or_else(|e| e.into_inner());
        let (mut count, _) = DECODING.1.wait_timeout_while(count, Duration::from_secs(2), |count| *count >= MAX_CONCURRENT_DECODES)
            .unwrap_or_else(|e| e.into_inner());
        if *count >= MAX_CONCURRENT_DECODES { return Err(AppError::Other("image decoder busy; retry".into())); }
        *count += 1;
        Ok(Self)
    }
}
impl Drop for DecodePermit {
    fn drop(&mut self) {
        *DECODING.0.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        DECODING.1.notify_one();
    }
}

fn validate_dimensions(width: u32, height: u32) -> AppResult<()> {
    if width == 0 || height == 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err(AppError::Other("image dimensions exceed capture budget".into()));
    }
    Ok(())
}

fn decode_bounded(bytes: &[u8], format: Option<ImageFormat>) -> AppResult<RgbaImage> {
    let _permit = DecodePermit::acquire()?;
    let mut reader = match format {
        Some(format) => ImageReader::with_format(Cursor::new(bytes), format),
        None => ImageReader::new(Cursor::new(bytes)).with_guessed_format()?,
    };
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(decode_err)?;
    let (width, height) = decoder.dimensions();
    validate_dimensions(width, height)?;
    let remaining = MAX_DECODE_BYTES.checked_sub(decoder.total_bytes())
        .ok_or_else(|| AppError::Other("image decoded bytes exceed capture budget".into()))?;
    limits.max_alloc = Some(remaining);
    decoder.set_limits(limits).map_err(decode_err)?;
    // The codec allocation limit is best effort; the app checks frame dimensions and output
    // bytes itself before allocating the output. This is not a whole-process RSS guarantee.
    Ok(DynamicImage::from_decoder(decoder).map_err(decode_err)?.to_rgba8())
}

fn decode_err(e: image::ImageError) -> AppError {
    AppError::Other(format!("image decode: {e}"))
}

pub fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
}

pub fn is_gif(bytes: &[u8]) -> bool {
    bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")
}

pub fn decode(bytes: &[u8]) -> AppResult<RgbaImage> {
    if bytes.len() > MAX_IMAGE_BYTES { return Err(AppError::Other("image input exceeds 50 MiB".into())); }
    if is_gif(bytes) { return decode_gif(bytes); }
    decode_bounded(bytes, None)
}

/// Validate the complete animation before retaining bytes for WebView playback. Decoding
/// only frame zero would let corrupt tails and tiny compressed animation bombs bypass limits.
fn decode_gif(bytes: &[u8]) -> AppResult<RgbaImage> {
    let _permit = DecodePermit::acquire()?;
    let mut decoder = image::codecs::gif::GifDecoder::new(Cursor::new(bytes)).map_err(decode_err)?;
    let (width, height) = decoder.dimensions();
    validate_dimensions(width, height)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    // The returned first frame is retained while subsequent frames are checked.
    limits.max_alloc = Some(MAX_DECODE_BYTES.saturating_sub(u64::from(width) * u64::from(height) * 4));
    decoder.set_limits(limits).map_err(decode_err)?;
    let mut first = None;
    let mut total_pixels = 0u64;
    for (index, frame) in decoder.into_frames().enumerate() {
        if index >= MAX_GIF_FRAMES { return Err(AppError::Other("GIF exceeds 512 frames".into())); }
        let frame = frame.map_err(decode_err)?.into_buffer();
        total_pixels += u64::from(frame.width()) * u64::from(frame.height());
        if total_pixels > MAX_GIF_TOTAL_PIXELS { return Err(AppError::Other("GIF exceeds 128 million decoded pixels".into())); }
        if first.is_none() { first = Some(frame); }
    }
    first.ok_or_else(|| AppError::Other("GIF contains no frames".into()))
}

pub struct IconFrame {
    pub pixels: RgbaImage,
    pub delay: Duration,
}

/// Decode once for the native tray. At most 512 × 64 × 64 × 4 bytes are retained;
/// full-size frame validation and decoder admission use the normal image budgets.
pub fn decode_icon_animation(bytes: &[u8]) -> AppResult<Vec<IconFrame>> {
    if bytes.len() > MAX_IMAGE_BYTES { return Err(AppError::Other("image input exceeds 50 MiB".into())); }
    if !is_gif(bytes) { return Err(AppError::Other("tray animation requires GIF".into())); }
    let _permit = DecodePermit::acquire()?;
    let mut decoder = image::codecs::gif::GifDecoder::new(Cursor::new(bytes)).map_err(decode_err)?;
    let (width, height) = decoder.dimensions();
    validate_dimensions(width, height)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_BYTES.saturating_sub((MAX_GIF_FRAMES * 64 * 64 * 4) as u64));
    decoder.set_limits(limits).map_err(decode_err)?;
    let mut frames = Vec::new();
    let mut total_pixels = 0u64;
    for (index, frame) in decoder.into_frames().enumerate() {
        if index >= MAX_GIF_FRAMES { return Err(AppError::Other("GIF exceeds 512 frames".into())); }
        let frame = frame.map_err(decode_err)?;
        total_pixels += u64::from(frame.buffer().width()) * u64::from(frame.buffer().height());
        if total_pixels > MAX_GIF_TOTAL_PIXELS { return Err(AppError::Other("GIF exceeds 128 million decoded pixels".into())); }
        let (numerator, denominator) = frame.delay().numer_denom_ms();
        let ms = u64::from(numerator).div_ceil(u64::from(denominator).max(1)).max(100);
        frames.push(IconFrame {
            pixels: square_icon(frame.buffer(), 64),
            delay: Duration::from_millis(ms),
        });
    }
    if frames.is_empty() { return Err(AppError::Other("GIF contains no frames".into())); }
    Ok(frames)
}

/// Static formats retain cross-format pixel deduplication. GIF identity includes the whole
/// animation, so two files with the same first frame never overwrite each other's content.
pub fn content_hash(bytes: &[u8], img: &RgbaImage) -> String {
    if !is_gif(bytes) { return pixel_hash(img); }
    let mut hash = Sha256::new();
    hash.update(b"pebblenote:gif:v1\0");
    hash.update(bytes);
    hex::encode(hash.finalize())
}

/// Decodes a CF_DIB / CF_DIBV5 payload by prefixing the BITMAPFILEHEADER it lacks.
pub fn decode_dib(dib: &[u8]) -> AppResult<RgbaImage> {
    if dib.len() > MAX_IMAGE_BYTES { return Err(AppError::Other("image input exceeds 50 MiB".into())); }
    let bad = || AppError::Other("malformed DIB".into());
    let u32_at = |o: usize| dib.get(o..o + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()));
    let header_size = u32_at(0).ok_or_else(bad)? as usize;
    let bit_count = dib.get(14..16).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or_else(bad)?;
    let compression = u32_at(16).ok_or_else(bad)?;
    let clr_used = u32_at(32).unwrap_or(0) as usize;

    const BI_BITFIELDS: u32 = 3;
    const BI_ALPHABITFIELDS: u32 = 6;
    let masks = match (compression, header_size) {
        (BI_BITFIELDS, 40) => 12,
        (BI_ALPHABITFIELDS, 40) => 16,
        _ => 0,
    };
    let colors = if clr_used > 0 { clr_used } else if bit_count <= 8 { 1 << bit_count } else { 0 };
    let off_bits = header_size.checked_add(masks).and_then(|n| colors.checked_mul(4).and_then(|c| n.checked_add(c)))
        .and_then(|n| n.checked_add(14)).ok_or_else(bad)?;
    if header_size < 40 || header_size > dib.len() || off_bits > 14 + dib.len() { return Err(bad()); }

    let mut bmp = Vec::with_capacity(14 + dib.len());
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&((14 + dib.len()) as u32).to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&(off_bits as u32).to_le_bytes());
    bmp.extend_from_slice(dib);

    let mut img = decode_bounded(&bmp, Some(ImageFormat::Bmp))?;
    // 32bpp screenshots often leave the reserved byte at 0; treat as opaque instead of invisible.
    if img.as_raw().as_chunks::<4>().0.iter().all(|p| p[3] == 0) {
        for p in img.as_mut().as_chunks_mut::<4>().0 {
            p[3] = 255;
        }
    }
    Ok(img)
}

/// Content hash over dimensions + RGBA pixels, so the same picture dedupes across formats.
pub fn pixel_hash(img: &RgbaImage) -> String {
    let mut h = Sha256::new();
    h.update(img.width().to_le_bytes());
    h.update(img.height().to_le_bytes());
    h.update(img.as_raw());
    hex::encode(h.finalize())
}

/// Encodes a bottom-up 32bpp BI_RGB DIB (BITMAPINFOHEADER + BGRA rows) for CF_DIB.
pub fn encode_dib(img: &RgbaImage) -> Vec<u8> {
    let (w, h) = img.dimensions();
    let mut d = Vec::with_capacity(40 + (w * h * 4) as usize);
    d.extend_from_slice(&40u32.to_le_bytes());
    d.extend_from_slice(&(w as i32).to_le_bytes());
    d.extend_from_slice(&(h as i32).to_le_bytes());
    d.extend_from_slice(&1u16.to_le_bytes());
    d.extend_from_slice(&32u16.to_le_bytes());
    d.extend_from_slice(&0u32.to_le_bytes());
    d.extend_from_slice(&(w * h * 4).to_le_bytes());
    d.extend_from_slice(&[0; 16]);
    let row_bytes = (w as usize) * 4;
    for row in img.as_raw().chunks_exact(row_bytes).rev() {
        for px in row.as_chunks::<4>().0 {
            d.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
        }
    }
    d
}

pub fn encode_png(img: &RgbaImage) -> AppResult<Vec<u8>> {
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png).map_err(|e| AppError::Other(format!("png encode: {e}")))?;
    Ok(out.into_inner())
}

pub fn encode_webp(img: &RgbaImage) -> AppResult<Vec<u8>> {
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::WebP).map_err(|e| AppError::Other(format!("webp encode: {e}")))?;
    Ok(out.into_inner())
}

/// Downscales to fit within `max` px on the longest side; never upscales.
pub fn fit(img: &RgbaImage, max: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    if w <= max && h <= max {
        return img.clone();
    }
    let scale = max as f64 / w.max(h) as f64;
    let (nw, nh) = (((w as f64 * scale).round() as u32).max(1), ((h as f64 * scale).round() as u32).max(1));
    image::imageops::resize(img, nw, nh, image::imageops::FilterType::Triangle)
}

/// Fits `img` within `max` px and centers it on a square transparent canvas for tray/window icons.
pub fn square_icon(img: &RgbaImage, max: u32) -> RgbaImage {
    let fitted = fit(img, max);
    let (w, h) = fitted.dimensions();
    if w == h {
        return fitted;
    }
    let side = w.max(h);
    let mut canvas = RgbaImage::from_pixel(side, side, image::Rgba([0, 0, 0, 0]));
    let ox = (side - w) / 2;
    let oy = (side - h) / 2;
    image::imageops::overlay(&mut canvas, &fitted, i64::from(ox), i64::from(oy));
    canvas
}

pub fn is_image_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].iter().any(|ext| lower.ends_with(ext))
}

#[cfg(test)]
pub(crate) fn test_gif(colors: &[[u8; 4]]) -> Vec<u8> {
    let mut bytes = Vec::new();
    image::codecs::gif::GifEncoder::new(&mut bytes)
        .encode_frames(colors.iter().map(|color| image::Frame::new(RgbaImage::from_pixel(2, 2, image::Rgba(*color)))))
        .unwrap();
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn animation_identity_preserves_frames_and_stays_distinct_from_static_pixels() {
        let first = [255, 0, 0, 255];
        let a = test_gif(&[first, [0, 255, 0, 255]]);
        let b = test_gif(&[first, [0, 0, 255, 255]]);
        let a_pixels = decode(&a).unwrap();
        let b_pixels = decode(&b).unwrap();
        assert_eq!(a_pixels, b_pixels);
        assert_ne!(content_hash(&a, &a_pixels), content_hash(&b, &b_pixels));
        assert_ne!(content_hash(&a, &a_pixels), pixel_hash(&a_pixels));
        let png = encode_png(&a_pixels).unwrap();
        assert_eq!(content_hash(&png, &a_pixels), pixel_hash(&a_pixels));
    }

    #[test]
    fn rejects_animations_over_frame_budget_even_with_small_first_frame() {
        let colors = vec![[10, 20, 30, 255]; MAX_GIF_FRAMES];
        assert!(decode(&test_gif(&colors)).is_ok());
        let mut over = colors;
        over.push([40, 50, 60, 255]);
        assert!(decode(&test_gif(&over)).is_err());
        assert!(decode_icon_animation(&test_gif(&over)).is_err());
    }

    #[test]
    fn tray_animation_keeps_frame_order_delays_and_small_bounded_icons() {
        let mut bytes = Vec::new();
        let make = |color, ms| image::Frame::from_parts(
            RgbaImage::from_pixel(160, 80, image::Rgba(color)), 0, 0,
            image::Delay::from_numer_denom_ms(ms, 1),
        );
        image::codecs::gif::GifEncoder::new(&mut bytes)
            .encode_frames([make([255, 0, 0, 255], 20), make([0, 0, 255, 255], 350)])
            .unwrap();
        let frames = decode_icon_animation(&bytes).unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].delay, Duration::from_millis(100));
        assert_eq!(frames[1].delay, Duration::from_millis(350));
        assert!(frames.iter().all(|frame| frame.pixels.dimensions() == (64, 64)));
        assert_eq!(frames[0].pixels.get_pixel(32, 32).0, [255, 0, 0, 255]);
        assert_eq!(frames[1].pixels.get_pixel(32, 32).0, [0, 0, 255, 255]);
        assert_eq!(frames[0].pixels.get_pixel(0, 0).0[3], 0);
        assert!(decode_icon_animation(b"not a GIF").is_err());
        let truncated = &bytes[..bytes.len() / 2];
        assert!(decode_icon_animation(truncated).is_err());
    }

    #[test]
    fn image_pixel_and_dimension_boundaries() {
        assert!(validate_dimensions(8000, 4000).is_ok());
        assert!(validate_dimensions(8000, 4001).is_err());
        assert!(validate_dimensions(MAX_IMAGE_DIMENSION, 1).is_ok());
        assert!(validate_dimensions(MAX_IMAGE_DIMENSION + 1, 1).is_err());
        assert!(validate_dimensions(0, 1).is_err());
        assert!(validate_dimensions(u32::MAX, u32::MAX).is_err());
    }

    #[test]
    fn oversized_bmp_header_is_rejected_before_pixel_allocation() {
        let mut dib = sample_dib();
        dib[4..8].copy_from_slice(&8000i32.to_le_bytes());
        dib[8..12].copy_from_slice(&4001i32.to_le_bytes());
        assert!(decode_dib(&dib).is_err());
    }

    /// 2×1 bottom-up 32bpp BI_RGB DIB with zeroed alpha, as produced by PrtSc.
    fn sample_dib() -> Vec<u8> {
        let mut d = Vec::new();
        d.extend_from_slice(&40u32.to_le_bytes()); // biSize
        d.extend_from_slice(&2i32.to_le_bytes()); // width
        d.extend_from_slice(&1i32.to_le_bytes()); // height
        d.extend_from_slice(&1u16.to_le_bytes()); // planes
        d.extend_from_slice(&32u16.to_le_bytes()); // bit count
        d.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        d.extend_from_slice(&8u32.to_le_bytes()); // image size
        d.extend_from_slice(&[0; 16]); // ppm x/y, clr used/important
        d.extend_from_slice(&[0, 0, 255, 0, 255, 0, 0, 0]); // BGRA: red, blue
        d
    }

    #[test]
    fn decodes_dib_and_fixes_alpha() {
        let img = decode_dib(&sample_dib()).unwrap();
        assert_eq!(img.dimensions(), (2, 1));
        assert_eq!(img.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(img.get_pixel(1, 0).0, [0, 0, 255, 255]);
    }

    #[test]
    fn same_pixels_same_hash_across_formats() {
        let from_dib = decode_dib(&sample_dib()).unwrap();
        let from_png = decode(&encode_png(&from_dib).unwrap()).unwrap();
        assert_eq!(pixel_hash(&from_dib), pixel_hash(&from_png));
    }

    #[test]
    fn dib_roundtrip() {
        // BI_RGB carries no alpha semantics (PNG does), so compare opaque pixels.
        let mut img = RgbaImage::from_pixel(3, 2, image::Rgba([0, 0, 0, 255]));
        img.put_pixel(0, 0, image::Rgba([10, 20, 30, 255]));
        img.put_pixel(2, 1, image::Rgba([200, 100, 50, 255]));
        assert_eq!(decode_dib(&encode_dib(&img)).unwrap(), img);
    }

    #[test]
    fn rejects_truncated_dib() {
        assert!(decode_dib(&[1, 2, 3]).is_err());
    }

    #[test]
    fn fit_downscales_only() {
        let big = RgbaImage::new(2000, 1000);
        assert_eq!(fit(&big, 256).dimensions(), (256, 128));
        let small = RgbaImage::new(100, 50);
        assert_eq!(fit(&small, 256).dimensions(), (100, 50));
    }

    #[test]
    fn detects_png_header() {
        let img = RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]));
        let png = encode_png(&img).unwrap();
        assert!(is_png(&png));
        assert!(!is_png(&encode_dib(&img)));
        assert!(!is_png(b"not a png"));
    }
}
