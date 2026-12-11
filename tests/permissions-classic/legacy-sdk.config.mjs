import {resolve} from 'node:path'
import {defineConfig} from 'electron-vite'
import react from '@vitejs/plugin-react'
const source=process.env.DC_LEGACY_SOURCE,build=process.env.DC_EFFORT_BUILD,entry=process.env.DC_LEGACY_ENTRY
if(!source||!entry||!build?.startsWith('/tmp/dc0313/qa/legacy-sdk/'))throw new Error('Use legacy-sdk-run.mjs; isolated output only')
const alias={'@shared':resolve(source,'src/shared')}
const observe={name:'legacy-sdk-observe-only',enforce:'pre',transform(code,id){
 if(id!==resolve(source,'src/main/engine.ts'))return
 const needle='rt.q = sdk.query({ prompt: input, options })'
 if(!code.includes(needle))throw new Error('Review real SDK query entry')
 return code.replace(needle,'__legacyOptions.set(taskId, options); '+needle)+'\nconst __legacyOptions=new Map()\nexport function __qaOptions(id){return __legacyOptions.get(id)}\nexport function __qaRuntime(id){return runtimes.get(id)}\n'
}}
export default defineConfig({
 main:{resolve:{alias},plugins:[observe],build:{outDir:resolve(build,'main'),rollupOptions:{input:{index:entry}}}},
 preload:{resolve:{alias},build:{outDir:resolve(build,'preload'),rollupOptions:{input:{index:resolve(source,'src/preload/index.ts')}}}},
 renderer:{root:resolve(source,'src/renderer'),resolve:{alias:{...alias,'@':resolve(source,'src/renderer/src')}},plugins:[react()],build:{outDir:resolve(build,'renderer'),emptyOutDir:true,rollupOptions:{input:{index:resolve(source,'src/renderer/index.html')}}}}
})
