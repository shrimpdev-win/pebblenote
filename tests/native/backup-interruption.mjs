/** Abrupt termination at actual native restoration boundaries; fresh synthetic profile only. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NativeApp } from "./recovery.mjs";

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const hash = async file => createHash("sha256").update(await fs.readFile(file)).digest("hex");
const readJson = async file => JSON.parse((await fs.readFile(file,"utf8")).replace(/^\uFEFF/,""));
const same = (a,b) => path.resolve(a.replace(/^\\\\\?\\/, "")).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, "")).toLowerCase();
const absent = async file => { try { await fs.lstat(file); return false; } catch(error) { if(error.code === "ENOENT") return true; throw error; } };
const invoke = (app,command,args={}) => app.controlPage.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const fields = ["id","doc","contentText","title","contentMd","color","images","bgHash","bgTint","bgBlur","bgPos","bgChoices","bgTransparent","bgOpacity","deletedAt"];
const pick = note => Object.fromEntries(fields.map(key=>[key,note[key]]));
async function until(predicate,label,timeout=45_000) {
  const end=Date.now()+timeout;
  do { if(await predicate()) return; await new Promise(resolve=>setTimeout(resolve,100)); } while(Date.now()<end);
  throw new Error(`Timed out: ${label}`);
}

export async function runInterruption(config, stage) {
  assert.ok(["journal_written","database_replaced"].includes(stage));
  const report={suite:"Native restoration interruption",stage,startedAt:new Date().toISOString(),status:"running",launches:[],processLog:[],
    scope:"Actual data_restore restart, one-shot native-validation fault at the durable-journal or atomic-replacement boundary after an observer handle handshake, then ordinary recovery startup. No fabricated journal or guessed kill timing.",
    limitations:["The stage waits up to 15 seconds for the observer handle before terminating; this is not wall-clock-immediate termination, physical power loss or storage hardware failure.","The two stages have different current recovery outcomes: pending candidates are retried; consumed candidates roll back to the preceding safety snapshot. Both fixtures have an existing valid database; first-profile restoration is separate.","Playwright CDP uses focus emulation; this is storage/IPC evidence, not physical input, native focus, installer or production clipboard evidence."],
    references:["https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-terminateprocess"]};
  const app=new NativeApp(config,report);
  await app.verifyConfiguration();
  const {stdout}=await exec(config.python ?? "python",[path.join(here,"backup-matrix-fixture.py"),"--inspect",app.root],{windowsHide:true,maxBuffer:8*1024*1024});
  report.fixtureInspection=JSON.parse(stdout);
  const fixture=report.fixtureInspection.manifest;
  const settingKeys=Object.keys(fixture.initial.settings);
  report.settingsComparisonFields=settingKeys; report.runtimeSettingsObservations=[];
  report.initialDatabaseHealth=await app.databaseHealth();
  report.nativeAppRunner=report.runner;
  report.runner={path:"tests/native/backup-interruption.mjs",sha256:await hash(fileURLToPath(import.meta.url)),exitHelperSha256:await hash(path.join(here,"restore-fault-exit.ps1"))};
  await fs.mkdir(config.evidenceDir,{recursive:true});
  const output=path.join(config.evidenceDir,"native-backup-interruption.json");
  await fs.writeFile(output,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
  const persist=()=>fs.writeFile(output,JSON.stringify(report,null,2)+"\n");
  async function identity() {
    const state=await app.control("status");
    assert.equal(state.pid,app.pid); assert.equal(state.capturePaused,true);
    assert.ok(same(state.profileRoot,app.root) && same(state.dataDir,app.data));
  }
  const snapshot=async()=>{
    const settings=await invoke(app,"settings_get_all");
    report.runtimeSettingsObservations.push({at:new Date().toISOString(),...Object.fromEntries(Object.entries(settings).filter(([key])=>/autostart/i.test(key)))});
    return {notes:await Promise.all(fixture.initial.notes.map(async note=>pick(await app.note(note.id)))),settings:Object.fromEntries(settingKeys.map(key=>[key,settings[key]]))};
  };
  async function sqlNotes(db) {
    const source="import json,sqlite3,sys; from pathlib import Path; c=sqlite3.connect(Path(sys.argv[1]).resolve(strict=True).as_uri()+'?mode=ro',uri=True); print(json.dumps(list(c.execute('SELECT id,title,content_text,doc FROM notes ORDER BY id'))))";
    const {stdout}=await exec(config.python ?? "python",["-c",source,db],{windowsHide:true,maxBuffer:8*1024*1024});
    return JSON.parse(stdout);
  }
  const sqlExpected=value=>value.notes.map(n=>[n.id,n.title,n.contentText,n.doc]);
  let verified=false,restartInFlight=false,receiptPid=null;
  try {
    await app.start(); await identity(); verified=true;
    const original=await snapshot();
    const backup=await invoke(app,"data_backup");
    assert.ok(same(path.dirname(backup),path.join(app.data,"backups")));
    const backupHash=await hash(backup);
    const note=await app.note(1);
    await invoke(app,"note_save",{id:1,doc:note.doc,contentText:note.contentText,title:`Synthetic live revision before ${stage}`,contentMd:note.contentMd,blobHashes:note.images});
    const before=await snapshot(); assert.notDeepEqual(before,original);
    const nonce=randomBytes(16).toString("hex");
    const armed=await app.control("arm_restore_interruption",{marker:JSON.stringify({stage,nonce})});
    assert.deepEqual(armed,{armed:true,stage,nonce});
    const receiptPath=path.join(app.root,"restore-interruption.json");
    assert.ok(await absent(receiptPath));
    const oldPid=app.pid;
    restartInFlight=true;
    const restoring=invoke(app,"data_restore",{name:path.basename(backup)}).then(value=>({value}),error=>({error:String(error)}));
    await until(()=>!app.alive(oldPid),"original process exits for actual restoration restart");
    await app.browser?.close().catch(()=>{}); app.browser=null; app.pid=null; verified=false;
    await until(async()=>!(await absent(receiptPath)),"native fault stage receipt");
    const receipt=await readJson(receiptPath);
    assert.equal(receipt.schemaVersion,1); assert.equal(receipt.stage,stage); assert.equal(receipt.nonce,nonce);
    assert.ok(same(receipt.profileRoot,app.root) && same(receipt.dataDir,app.data) && same(receipt.exe,config.exe));
    assert.ok(Number.isInteger(receipt.pid) && receipt.pid>0 && receipt.pid!==oldPid);
    receiptPid=receipt.pid;
    assert.equal(receipt.terminationMethod,"TerminateProcess(current process)"); assert.equal(receipt.requestedExitCode,137);
    const observed=await exec("powershell.exe",["-NoProfile","-File",path.join(here,"restore-fault-exit.ps1"),"-ProfileRoot",app.root,"-ExpectedNonce",nonce,"-Exe",config.exe,"-ExeSha256",config.expectedExeSha256],{windowsHide:true,timeout:25_000,maxBuffer:1024*1024});
    const exit=JSON.parse(observed.stdout.replace(/^\uFEFF/,""));
    assert.equal(exit.pid,receipt.pid); assert.equal(exit.exitCode,137); assert.equal(exit.processHandleAcquiredBeforeRelease,true);
    await until(()=>!app.alive(receipt.pid),"faulted native process really exits"); restartInFlight=false;
    report.fault={receipt,receiptSha256:await hash(receiptPath),exit,originalPid:oldPid,originalExited:true,faultedPidExited:true,restoreIpc:await restoring};
    const journalPath=path.join(app.data,"restore-journal.json"),pendingPath=path.join(app.data,"restore-pending.db");
    assert.ok(!(await absent(journalPath))); assert.ok(await absent(path.join(app.root,".restore-interruption-arm.json")));
    const journal=await readJson(journalPath);
    assert.equal(path.basename(journal.previous_backup),journal.previous_backup);
    assert.ok(journal.previous_backup.endsWith("-before-restore.db"));
    const safetyPath=path.join(app.data,"backups",journal.previous_backup);
    assert.deepEqual(await sqlNotes(safetyPath),sqlExpected(before));
    const pendingPresent=!(await absent(pendingPath));
    assert.equal(pendingPresent,stage==="journal_written");
    const atFault=await sqlNotes(app.db);
    assert.deepEqual(atFault,sqlExpected(stage==="journal_written"?before:original));
    report.interruptedState={journal,journalSha256:await hash(journalPath),pendingPresent,databaseNotes:atFault,precedingSnapshotPreserved:true,databaseHealth:await app.databaseHealth()}; await persist();
    // Both the arm and old process are gone. The real startup path handles the
    // journal and any remaining candidate; the runner never repairs either file.
    await app.start(); await identity(); verified=true;
    assert.notEqual(app.pid,oldPid); assert.notEqual(app.pid,receipt.pid);
    const expected=stage==="journal_written"?original:before;
    const recovered=await snapshot(); assert.deepEqual(recovered,expected);
    assert.ok(await absent(journalPath) && await absent(pendingPath) && await absent(path.join(app.root,".restore-interruption-arm.json")));
    assert.equal(await hash(backup),backupHash);
    const images=[];
    for(const image of fixture.images) {
      const file=path.join(app.data,image.relativePath);
      assert.ok(same(await fs.realpath(file),file)); assert.equal(await hash(file),image.fileSha256);
      images.push({hash:image.hash,sha256:image.fileSha256});
    }
    report.recovery={pid:app.pid,outcome:stage==="journal_written"?"pending candidate retried after rollback":"preceding snapshot restored after consumed candidate",snapshot:recovered,databaseHealth:await app.databaseHealth(),pendingAbsent:true,journalAbsent:true,armConsumed:true,sourceBackupUnchanged:true,imagesUnchanged:images};
    report.status="passed_recorded_stage";
  } catch(error) {report.status="failed";report.error={message:error.message,stack:error.stack};}
  finally {
    if(verified && app.pid) {
      try {await identity();await app.quit();report.shutdown={normalQuit:true};report.finalDatabaseHealth=await app.databaseHealth();}
      catch(error) {report.status="failed";report.cleanupError=String(error);report.shutdown={normalQuit:false,ownerFollowupRequired:true};}
    } else report.shutdown={normalQuit:false,ownerFollowupRequired:Boolean(app.pid)||restartInFlight,restartInFlight,receiptPid,reason:"No currently verified live IPC process; no external kill issued"};
    await app.browser?.close().catch(()=>{});
    report.finishedAt=new Date().toISOString();await persist();
  }
  return report;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const at=process.argv.indexOf("--config"),stageAt=process.argv.indexOf("--stage");
  assert.ok(at>0 && stageAt>0 && process.argv[at+1] && process.argv[stageAt+1]);
  const report=await runInterruption(await readJson(process.argv[at+1]),process.argv[stageAt+1]);
  console.log(JSON.stringify({status:report.status,stage:report.stage,error:report.error,cleanupError:report.cleanupError}));
  process.exit(report.status==="passed_recorded_stage"?0:1);
}
