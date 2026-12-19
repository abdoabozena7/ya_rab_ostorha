// Build-time backport of three r158's non-blocking program compilation to the pinned three 0.152.2.
// r152 queries a program's uniforms right after gl.linkProgram, so every compile waits for the driver
// before the next one can start. These edits defer that query until the first draw, add the r158
// `WebGLProgram.isReady()` (KHR_parallel_shader_compile) and add `renderer.compileOnly`, under which a render
// queues every program its draws need without drawing or waiting (one-time PMREM/cube-map bakes still draw).
// Every edit must match exactly; a three upgrade fails the build instead of silently losing the patch.
import { readFile } from "node:fs/promises";

const THREE_MODULE = /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js$/;

const EDITS = [
  {
    name: "lazy uniform list in getProgram",
    count: 1,
    find: [
      "\t\t\tconst progUniforms = program.getUniforms();",
      "\t\t\tconst uniformsList = WebGLUniforms.seqWithValue( progUniforms.seq, uniforms );",
      "",
      "\t\t\tmaterialProperties.currentProgram = program;",
      "\t\t\tmaterialProperties.uniformsList = uniformsList;",
    ].join("\n"),
    replace: [
      "\t\t\tmaterialProperties.currentProgram = program;",
      "\t\t\tmaterialProperties.uniformsList = null;",
    ].join("\n"),
  },
  {
    name: "uniform list getter and draw skip in setProgram",
    count: 1,
    find: "\t\tfunction setProgram( camera, scene, geometry, material, object ) {\n",
    replace: [
      "\t\tfunction getUniformList( materialProperties ) {",
      "",
      "\t\t\tif ( materialProperties.uniformsList === null ) {",
      "",
      "\t\t\t\tconst progUniforms = materialProperties.currentProgram.getUniforms();",
      "\t\t\t\tmaterialProperties.uniformsList = WebGLUniforms.seqWithValue( progUniforms.seq, materialProperties.uniforms );",
      "",
      "\t\t\t}",
      "",
      "\t\t\treturn materialProperties.uniformsList;",
      "",
      "\t\t}",
      "",
      "\t\tfunction setProgram( camera, scene, geometry, material, object ) {",
      "",
    ].join("\n"),
  },
  {
    name: "uniform uploads use the lazy list",
    count: 2,
    find: "WebGLUniforms.upload( _gl, materialProperties.uniformsList, m_uniforms, textures );",
    replace: "WebGLUniforms.upload( _gl, getUniformList( materialProperties ), m_uniforms, textures );",
  },
  {
    name: "compile-only draws queue their program and stop",
    count: 1,
    find: [
      "\t\t\t\tprogram = getProgram( material, scene, object );",
      "",
      "\t\t\t}",
      "",
      "\t\t\tlet refreshProgram = false;",
    ].join("\n"),
    replace: [
      "\t\t\t\tprogram = getProgram( material, scene, object );",
      "",
      "\t\t\t}",
      "",
      "\t\t\tif ( _this.compileOnly === true ) return null;",
      "",
      "\t\t\tlet refreshProgram = false;",
    ].join("\n"),
  },
  {
    name: "renderBufferDirect honours a compile-only draw",
    count: 1,
    find: [
      "\t\t\tconst program = setProgram( camera, scene, geometry, material, object );",
      "",
      "\t\t\tstate.setMaterial( material, frontFaceCW );",
    ].join("\n"),
    replace: [
      "\t\t\tconst program = setProgram( camera, scene, geometry, material, object );",
      "",
      "\t\t\tif ( program === null ) return;",
      "",
      "\t\t\tstate.setMaterial( material, frontFaceCW );",
    ].join("\n"),
  },
  {
    name: "WebGLProgram.isReady",
    count: 1,
    find: "\t// set up caching for uniform locations\n\n\tlet cachedUniforms;\n",
    replace: [
      "\t// KHR_parallel_shader_compile lets the driver link on worker threads while the app polls.",
      "",
      "\tlet programReady = ( renderer.extensions.has( 'KHR_parallel_shader_compile' ) === false );",
      "",
      "\tthis.isReady = function () {",
      "",
      "\t\tif ( programReady === false ) {",
      "",
      "\t\t\tprogramReady = gl.getProgramParameter( program, 37297 ); // COMPLETION_STATUS_KHR",
      "",
      "\t\t}",
      "",
      "\t\treturn programReady;",
      "",
      "\t};",
      "",
      "\t// set up caching for uniform locations",
      "",
      "\tlet cachedUniforms;",
      "",
    ].join("\n"),
  },
  // Environment PMREMs and equirect cube maps are baked once by internal renders and then cached, so their
  // draws must run even while the app is only queueing programs.
  {
    name: "PMREM texture bakes always draw",
    count: 1,
    find: [
      "\t\tconst cubeUVRenderTarget = renderTarget || this._allocateTargets();",
      "\t\tthis._textureToCubeUV( texture, cubeUVRenderTarget );",
      "\t\tthis._applyPMREM( cubeUVRenderTarget );",
      "\t\tthis._cleanup( cubeUVRenderTarget );",
      "",
      "\t\treturn cubeUVRenderTarget;",
    ].join("\n"),
    replace: [
      "\t\tconst compileOnly = this._renderer.compileOnly;",
      "\t\tthis._renderer.compileOnly = false;",
      "",
      "\t\tconst cubeUVRenderTarget = renderTarget || this._allocateTargets();",
      "\t\tthis._textureToCubeUV( texture, cubeUVRenderTarget );",
      "\t\tthis._applyPMREM( cubeUVRenderTarget );",
      "\t\tthis._cleanup( cubeUVRenderTarget );",
      "",
      "\t\tthis._renderer.compileOnly = compileOnly;",
      "",
      "\t\treturn cubeUVRenderTarget;",
    ].join("\n"),
  },
  {
    name: "PMREM scene bakes always draw",
    count: 1,
    find: [
      "\t\tconst cubeUVRenderTarget = this._allocateTargets();",
      "\t\tcubeUVRenderTarget.depthBuffer = true;",
      "",
      "\t\tthis._sceneToCubeUV( scene, near, far, cubeUVRenderTarget );",
      "",
      "\t\tif ( sigma > 0 ) {",
      "",
      "\t\t\tthis._blur( cubeUVRenderTarget, 0, 0, sigma );",
      "",
      "\t\t}",
      "",
      "\t\tthis._applyPMREM( cubeUVRenderTarget );",
      "\t\tthis._cleanup( cubeUVRenderTarget );",
      "",
      "\t\treturn cubeUVRenderTarget;",
    ].join("\n"),
    replace: [
      "\t\tconst compileOnly = this._renderer.compileOnly;",
      "\t\tthis._renderer.compileOnly = false;",
      "",
      "\t\tconst cubeUVRenderTarget = this._allocateTargets();",
      "\t\tcubeUVRenderTarget.depthBuffer = true;",
      "",
      "\t\tthis._sceneToCubeUV( scene, near, far, cubeUVRenderTarget );",
      "",
      "\t\tif ( sigma > 0 ) {",
      "",
      "\t\t\tthis._blur( cubeUVRenderTarget, 0, 0, sigma );",
      "",
      "\t\t}",
      "",
      "\t\tthis._applyPMREM( cubeUVRenderTarget );",
      "\t\tthis._cleanup( cubeUVRenderTarget );",
      "",
      "\t\tthis._renderer.compileOnly = compileOnly;",
      "",
      "\t\treturn cubeUVRenderTarget;",
    ].join("\n"),
  },
  {
    name: "equirect cube map bakes always draw",
    count: 1,
    find: [
      "\t\tconst camera = new CubeCamera( 1, 10, this );",
      "\t\tcamera.update( renderer, mesh );",
    ].join("\n"),
    replace: [
      "\t\tconst camera = new CubeCamera( 1, 10, this );",
      "\t\tconst compileOnly = renderer.compileOnly;",
      "\t\trenderer.compileOnly = false;",
      "\t\tcamera.update( renderer, mesh );",
      "\t\trenderer.compileOnly = compileOnly;",
    ].join("\n"),
  },
];

export function patchThreeModule(source) {
  let patched = source;
  for (const edit of EDITS) {
    const found = patched.split(edit.find).length - 1;
    if (found !== edit.count) {
      throw new Error(`three parallel-compile patch "${edit.name}" matched ${found} time(s), expected ${edit.count}. ` +
        "Re-check scripts/three-parallel-shader-compile.js against the installed three version.");
    }
    patched = patched.split(edit.find).join(edit.replace);
  }
  return patched;
}

export function threeParallelShaderCompile() {
  return {
    name: "three-parallel-shader-compile",
    setup(build) {
      build.onLoad({ filter: THREE_MODULE }, async ({ path }) => ({
        contents: patchThreeModule(await readFile(path, "utf8")),
        loader: "js",
      }));
    },
  };
}
