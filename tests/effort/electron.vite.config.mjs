import {resolve,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {defineConfig} from 'electron-vite'
import react from '@vitejs/plugin-react'
const here=dirname(fileURLToPath(import.meta.url)),repo=resolve(here,'../..'),build=process.env.DC_EFFORT_BUILD
if(!build || !resolve(build).startsWith('/tmp/dc0311/qa/'))throw new Error('Only isolated /tmp/dc0311/qa build permitted')
const alias={'@shared':resolve(repo,'src/shared')}
const observe={name:'effort-qa-observe',enforce:'pre',transform(code,id){
 if(id.replaceAll('\\','/')!==resolve(repo,'src/main/engine.ts').replaceAll('\\','/'))return
 const needle='rt.q = sdk.query({ prompt: input, options })'
 if(!code.includes(needle))throw new Error('Review changed real SDK query entry')
 return code.replace(needle,'__effortOptions.set(taskId, options); '+needle)+`\nconst __effortOptions=new Map()\nexport function __qaOptions(id){return __effortOptions.get(id)}\nexport function __qaRuntime(id){return runtimes.get(id)}\n`
}}
export default defineConfig({
 main:{resolve:{alias},plugins:[observe],build:{outDir:resolve(build,'main'),rollupOptions:{input:{index:resolve(here,'main-entry.ts')}}}},
 preload:{resolve:{alias},build:{outDir:resolve(build,'preload'),rollupOptions:{input:{index:resolve(repo,'src/preload/index.ts')}}}},
 renderer:{root:resolve(repo,'src/renderer'),resolve:{alias:{...alias,'@':resolve(repo,'src/renderer/src')}},plugins:[react()],build:{outDir:resolve(build,'renderer'),emptyOutDir:true,rollupOptions:{input:{index:resolve(repo,'src/renderer/index.html')}}}}
})
