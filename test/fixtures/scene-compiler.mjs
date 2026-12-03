// Test-only compiler process. Real engine compilation is exercised separately by verify-image-scene.mjs.
import {fileURLToPath} from 'node:url';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const self=fileURLToPath(import.meta.url);

// TEXV5/I1/B4, one uncompressed embedded PNG and one mip, as emitted by the official compiler.
function textureFromPng(png) {
  assert.equal(png.toString('ascii',12,16),'IHDR');
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  function integers(...values) {
    const result=Buffer.alloc(values.length*4);
    values.forEach((value,index)=>result.writeUInt32LE(value,index*4));
    return result;
  }
  return Buffer.concat([
    Buffer.from('TEXV0005\0TEXI0001\0'),integers(0,2,width,height,width,height,0),
    Buffer.from('TEXB0004\0'),integers(1,13,0,1,width,height,0,0,png.length),png
  ]);
}

if(process.argv[1]===self) {
  const mode=process.env.WE_TEST_SCENE_MODE;
  await fs.writeFile(process.env.WE_TEST_SCENE_PID,String(process.pid));
  if(mode==='stall') {setInterval(()=>{},1000);await new Promise(()=>{})}
  if(mode==='failure') process.exit(17);
  if(mode==='overflow') {process.stdout.write('x'.repeat(128*1024));process.exit(0)}
  const [input,output]=process.argv.slice(2);
  if(mode==='oversize') {await fs.writeFile(output,'x');await fs.truncate(output,33*1024*1024+1);process.exit(0)}
  if(mode==='corrupt') {await fs.writeFile(output,'broken TEX');process.exit(0)}
  // Using the other prepared sprite gives a structurally valid PNG/TEX of the wrong size.
  const pngPath=mode==='wrong-dimensions' ? path.join(path.dirname(input),'mcp_orb.png') : input;
  const texture=textureFromPng(await fs.readFile(pngPath));
  await fs.writeFile(output,mode==='truncated' ? texture.subarray(0,-1) : texture);
} else {
  const cp=createRequire(import.meta.url)('node:child_process'),original=cp.execFile;
  cp.execFile=function(command,args,options,callback) {
    if(path.basename(command)==='resourcecompiler64.exe') {
      assert.equal(options.shell,false);assert.equal(options.windowsHide,true);assert.equal(options.timeout,30000);assert.equal(options.maxBuffer,64*1024);
      assert.equal(args[0],'-tex');assert.equal(args[1],'-i');assert.equal(args[3],'-o');assert.equal(args.length,5);
      assert.ok(/materials\/mcp_(background|orb)\.png$/.test(args[2]));
      return original(process.execPath,[self,args[2],args[4]],options,callback);
    }
    return original(command,args,options,callback);
  };
  syncBuiltinESMExports();
}
