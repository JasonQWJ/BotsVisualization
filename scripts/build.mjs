import { build } from 'esbuild';
import { build as viteBuild } from 'vite';
import { rm, mkdir, readFile, writeFile, copyFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';

async function copyRegularTree(from, to) {
  const info = await lstat(from);
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to stage symlink: ${from}`);
  }
  if (info.isDirectory()) {
    await mkdir(to, { recursive: true });
    const entries = await readdir(from);
    for (const entry of entries) {
      await copyRegularTree(path.join(from, entry), path.join(to, entry));
    }
    return;
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to stage non-regular file: ${from}`);
  }
  await copyFile(from, to);
}

const stage = process.argv.slice(2).includes('--stage');
const mockBuild = process.env.VITE_BUILD_MOCK === '1';
if (stage && mockBuild) {
  throw new Error('--stage cannot be combined with VITE_BUILD_MOCK=1');
}
const dir = mockBuild ? 'dist-mock' : 'dist';
await rm(dir, { recursive:true, force:true });
await mkdir(dir, { recursive:true });
await build({ entryPoints:['src/worker/index.ts'], bundle:true, platform:'node', format:'esm', target:'node22', outfile:path.join(dir,'worker.mjs'), sourcemap:false, packages:'external' });
await viteBuild();
for (const name of ['editor','panel']) {
  const from = path.join(dir,'src','ui',name,'index.html');
  const html = await readFile(from, 'utf8');
  await mkdir(path.join(dir,name), {recursive:true});
  // Vite uses ../../../assets from its nested HTML location; relocate to dist/<surface>/.
  await writeFile(path.join(dir,name,'index.html'), html.replaceAll('../../../assets/', '../assets/'));
}
await rm(path.join(dir,'src'), {recursive:true,force:true});
console.log(`Built worker and local HTML surfaces in ${dir}/.`);
if (stage) {
  const stageDir = 'dist-plugin';
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });
  const manifestInfo = await lstat('orca-plugin.json');
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw new Error('Refusing to stage non-regular manifest: orca-plugin.json');
  }
  await copyFile('orca-plugin.json', path.join(stageDir, 'orca-plugin.json'));
  await copyRegularTree(dir, path.join(stageDir, 'dist'));
  console.log(`Staged clean plugin bundle in ${stageDir}/ (orca-plugin.json + dist/).`);
}
