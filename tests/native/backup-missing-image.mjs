/** Actual Windows missing-image confirmation, Cancel and Accept; synthetic profile only. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NativeApp } from "./recovery.mjs";
const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const hash = async (file) => createHash("sha256").update(await fs.readFile(file)).digest("hex");
const readJson = async (file) => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const same = (a,b) => path.resolve(a.replace(/^\\\\\?\\/, "")).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, "")).toLowerCase();
const absent = async (file) => { try { await fs.lstat(file); return false; } catch(error) { if(error.code === "ENOENT") return true; throw error; } };
const invoke = (app, command, args={}) => app.controlPage.evaluate(({command,args}) => window.__TAURI_INTERNALS__.invoke(command,args), {command,args});
const noteFields = ["id","doc","contentText","title","contentMd","color","images","bgHash","bgTint","bgBlur","bgPos","bgChoices","bgTransparent","bgOpacity","deletedAt"];
const semantic = (note) => Object.fromEntries(noteFields.map(key => [key, note[key]]));

export async function runMissingImage(config) {
  const report = { suite:"Native missing-image restoration confirmation", startedAt:new Date().toISOString(), status:"running", launches:[], processLog:[], results:[],
    scope:"Real data_backup/data_restore, PID-scoped UI Automation inspection and TDM_CLICK_BUTTON on the actual Windows confirmation; one synthetic PNG held aside inside a fresh validation profile.",
    limitations:["Playwright CDP uses focus emulation; not physical mouse/keyboard, Narrator, ZIP file-picker, interruption or power-loss evidence.","Only one missing synthetic PNG; no claim for every historical schema or image format."],
    references:["https://learn.microsoft.com/en-us/dotnet/api/system.windows.automation.automationelement.fromhandle","https://learn.microsoft.com/en-us/windows/win32/controls/tdm-click-button"] };
  const app = new NativeApp(config, report);
  await app.verifyConfiguration();
  const {stdout} = await exec(config.python ?? "python", [path.join(here,"backup-matrix-fixture.py"),"--inspect",app.root], {windowsHide:true,maxBuffer:8*1024*1024});
  report.fixtureInspection = JSON.parse(stdout);
  report.initialDatabaseHealth = await app.databaseHealth();
  const fixture = report.fixtureInspection.manifest;
  const settingKeys=Object.keys(fixture.initial.settings);
  report.settingsComparisonFields=settingKeys;
  report.runtimeSettingsObservations=[];
  report.nativeAppRunner = report.runner;
  report.runner = {path:"tests/native/backup-missing-image.mjs",sha256:await hash(fileURLToPath(import.meta.url)),dialogHelperSha256:await hash(path.join(here,"restore-dialog.ps1"))};
  await fs.mkdir(config.evidenceDir,{recursive:true});
  const output = path.join(config.evidenceDir,"native-missing-image.json");
  await fs.writeFile(output,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
  const persist = () => fs.writeFile(output,JSON.stringify(report,null,2)+"\n");
  async function identity() {
    const status = await app.control("status");
    assert.equal(status.pid,app.pid); assert.equal(status.capturePaused,true);
    assert.ok(same(status.profileRoot,app.root) && same(status.dataDir,app.data));
    return status;
  }
  const snapshot = async () => {
    const settings=await invoke(app,"settings_get_all");
    report.runtimeSettingsObservations.push({at:new Date().toISOString(),...Object.fromEntries(Object.entries(settings).filter(([key])=>/autostart/i.test(key)))});
    return {notes:await Promise.all(fixture.initial.notes.map(async n=>semantic(await app.note(n.id)))),settings:Object.fromEntries(settingKeys.map(key=>[key,settings[key]]))};
  };
  async function dialog(action) {
    const result = await exec("powershell.exe",["-NoProfile","-File",path.join(here,"restore-dialog.ps1"),"-OwnedPid",String(app.pid),"-Exe",config.exe,"-ExeSha256",config.expectedExeSha256,"-ProfileRoot",app.root,"-Action",action],{windowsHide:true,timeout:30_000,maxBuffer:1024*1024});
    return JSON.parse(result.stdout.replace(/^\uFEFF/,""));
  }
  let owned=false,held=false,original,stash;
  try {
    await app.start(); await identity(); owned=true;
    const backupSnapshot = await snapshot();
    const backup = await invoke(app,"data_backup");
    assert.ok(same(path.dirname(backup),path.join(app.data,"backups")));
    const backupHash = await hash(backup);
    const beforeNote = await app.note(1);
    await invoke(app,"note_save",{id:1,doc:beforeNote.doc,contentText:beforeNote.contentText,title:"Synthetic newer live title before missing-image restore",contentMd:beforeNote.contentMd,blobHashes:beforeNote.images});
    const liveSnapshot = await snapshot();
    assert.notDeepEqual(liveSnapshot,backupSnapshot);
    const image = fixture.images[0];
    original=path.join(app.data,"blobs",image.hash.slice(0,2),`${image.hash}.png`);
    stash=path.join(app.root,`held-${image.hash}.png`);
    assert.ok(same(await fs.realpath(original),original) && await absent(stash));
    assert.equal(await hash(original),image.fileSha256);
    await fs.rename(original,stash); held=true;
    report.missingImage={hash:image.hash,sha256:image.fileSha256,heldInsideSyntheticProfile:true};
    const previousPid=app.pid;
    const cancelling = invoke(app,"data_restore",{name:path.basename(backup)});
    // Attach a rejection handler immediately while the UIA helper awaits the native dialog.
    const cancelResult = cancelling.then(value=>({value}),error=>({error:String(error)}));
    report.dialogInspection = await dialog("Inspect"); await persist();
    const cancelUi = await dialog("Cancel");
    const cancelled = await cancelResult;
    assert.equal(cancelled.error,undefined); assert.equal(cancelled.value,false);
    await identity(); assert.equal(app.pid,previousPid);
    assert.deepEqual(await snapshot(),liveSnapshot);
    assert.ok(await absent(path.join(app.data,"restore-pending.db")) && await absent(path.join(app.data,"restore-journal.json")));
    assert.equal(await hash(backup),backupHash);
    report.results.push({name:"cancel-preserves-live-data-without-restart",status:"passed",dialog:cancelUi,unchangedSnapshot:liveSnapshot,samePid:true,pendingAbsent:true,journalAbsent:true}); await persist();
    const restoring = app.restore(path.basename(backup)).then(()=>({ok:true}),error=>({error:String(error)}));
    const acceptUi = await dialog("Accept");
    const restored = await restoring; assert.equal(restored.error,undefined); assert.equal(restored.ok,true);
    await identity(); assert.notEqual(app.pid,previousPid);
    assert.deepEqual(await snapshot(),backupSnapshot);
    assert.ok(await absent(original)); assert.equal(await hash(stash),image.fileSha256); assert.equal(await hash(backup),backupHash);
    const other=fixture.images[1]; assert.equal(await hash(path.join(app.data,other.relativePath)),other.fileSha256);
    assert.ok(await absent(path.join(app.data,"restore-pending.db")) && await absent(path.join(app.data,"restore-journal.json")));
    report.results.push({name:"accept-restores-backup-after-native-confirmation-and-restart",status:"passed",dialog:acceptUi,restoredSnapshot:backupSnapshot,previousPid,newPid:app.pid,missingImageStillAbsent:true,otherImageUnchanged:true,pendingAbsent:true,journalAbsent:true,sourceBackupUnchanged:true,databaseHealth:await app.databaseHealth()});
    report.status="passed_recorded_scope";
  } catch(error) { report.status="failed"; report.error={message:error.message,stack:error.stack}; }
  finally {
    if(owned && app.pid) {
      try { await identity(); await app.quit(); report.shutdown={normalQuit:true}; }
      catch(error) { report.status="failed"; report.cleanupError=String(error); report.shutdown={normalQuit:false,ownerFollowupRequired:true}; }
    }
    await app.browser?.close().catch(()=>{});
    if(held && !app.pid) {
      assert.ok(await absent(original) && same(await fs.realpath(stash),stash));
      await fs.rename(stash,original); report.fixtureImageReturnedAfterShutdown=true;
    }
    report.finishedAt=new Date().toISOString(); await persist();
  }
  return report;
}
if(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at=process.argv.indexOf("--config"); assert.ok(at>0 && process.argv[at+1]);
  const report=await runMissingImage(await readJson(process.argv[at+1]));
  console.log(JSON.stringify({status:report.status,results:report.results.map(({name,status})=>({name,status})),error:report.error,cleanupError:report.cleanupError}));
  process.exit(report.status === "passed_recorded_scope" ? 0:1);
}
