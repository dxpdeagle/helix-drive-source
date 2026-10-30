const os = require('os');
const path = require('path');
const fs = require('fs');
const { execSync, spawn } = require('child_process');
const { HelixNode, ProfileStore, FileVault } = require('D:/HELIX FINAL/packages/core/dist/index.js');
const W = require('D:/HELIX FINAL/packages/webdav/dist/index.js');

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();
  } catch (e) {
    return `EXIT ${e.status}: ${((e.stdout || '') + (e.stderr || '')).trim()}`;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Must be asynchronous: this process also hosts the WebDAV server, and a
// synchronous child (execSync/spawnSync) blocks the event loop, so the server
// cannot answer the redirector's Depth: 1 request and the probe reports an
// empty drive that is actually just an unresponsive test harness.
function shConsole(args, ms) {
  return new Promise((resolve) => {
    const child = spawn('cmd', ['/c', ...args], { stdio: 'inherit', windowsHide: true });
    const timer = setTimeout(() => child.kill(), ms);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve(signal ? `EXIT ${signal}` : `EXIT ${code}`);
    });
  });
}

(async () => {
  const dir = path.join(os.tmpdir(), 'helix-mount-' + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  const node = new HelixNode({
    dataDir: dir,
    profileStore: new ProfileStore(path.join(dir, 'p.json')),
    vault: new FileVault(path.join(dir, 'v.json'), 'pw'),
    appVersion: 't',
    deviceName: 'PC-A',
  });
  await node.start();
  await node.createGroup({
    groupName: 'Mount Test',
    displayName: 'Tester',
    storageRoot: path.join(dir, 'storage'),
    contributionBytes: 256 * 1024 * 1024,
  });
  await node.vfs.mkdir('/Seeded');
  await node.vfs.writeFile('/Seeded/readme.txt', Buffer.from('seed\r\n'));

  const s = new W.WebdavServer({
    vfs: node.vfs,
    onError: (e, c) => console.log('DAVERR', c, e.message),
    rootMode: false,
    trace: (line) => console.log('DAV', line),
  });
  const url = await s.start();
  console.log('WebDAV bridge started on fresh port', new URL(url).port);

  // Never touch the UNC path before mounting: a failed probe makes the
  // WebClient service cache a negative result for that host@port, after which
  // `net use` fails with system error 67.
  const letters = await W.availableLetters();
  const letter = process.env.HELIX_PROBE_LETTER || letters.at(-1);
  if (!letter || !letters.includes(letter.toUpperCase().replace(/:?$/, ':'))) {
    throw new Error('Set HELIX_PROBE_LETTER to a currently free drive letter before probing.');
  }
  try {
    await W.mountDrive({
      letter,
      url,
      replace: true,
      label: 'Helix Drive',
      iconPath: path.join('D:/HELIX FINAL/packages/desktop/src/renderer/assets/helix-drive.ico'),
    });
    console.log('MOUNTED', letter);
    await sleep(1000);
    console.log('--- dir root ---');
    console.log(await shConsole(['dir', `${letter}\\`], 60_000));
    console.log('--- dir subfolder ---');
    console.log(await shConsole(['dir', `${letter}\\Seeded`], 60_000));
    console.log('--- type file ---');
    console.log(await shConsole(['type', `${letter}\\Seeded\\readme.txt`], 60_000));
    console.log('--- net use detail ---');
    console.log(sh(`net use ${letter}`));
    console.log('--- Explorer label/icon registry ---');
    console.log(
      sh(
        `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${letter.replace(':', '')}" /s`,
      ),
    );
    // Explorer names the drive from the share key without the DavWWWRoot segment.
    const shareKey = W.davUncPath(url).replace(/\\DavWWWRoot(?=\\)/i, '').replace(/\\/g, '#');
    console.log('--- Explorer share label ---');
    console.log(
      sh(
        `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2\\${shareKey}" /v _LabelFromReg`,
      ),
    );
  } catch (e) {
    console.log('MOUNT FAILED', e.name, e.message, e.remedy || '');
  } finally {
    await W.unmountDrive(letter).catch(() => {});
    console.log('--- after unmount: branding removed ---');
    console.log(
      sh(
        `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${letter.replace(':', '')}" /s`,
      ),
    );
    console.log(
      sh(
        `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2\\${W.davUncPath(url).replace(/\\DavWWWRoot(?=\\)/i, '').replace(/\\/g, '#')}" /v _LabelFromReg`,
      ),
    );
    await s.stop();
    await node.stop();
    if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('helix-mount-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  process.exit(0);
})();
