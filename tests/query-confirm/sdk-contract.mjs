import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
const root=process.env.DC_QC_ROOT,reports=process.env.DC_QC_REPORTS
assert.ok(root && reports && resolve(process.env.HOME).startsWith(resolve(root)+'/'),'只允许 run.mjs 提供的隔离 HOME')
const sdk=await import('@anthropic-ai/claude-agent-sdk')
const r=await sdk.resolveSettings({cwd:root,settingSources:['user','project','local']})
const result={keys:Object.keys(r),effectiveKeys:Object.keys(r.effective||{}),sources:(r.sources||[]).map(s=>({source:s.source,path:s.path,keys:Object.keys(s.settings||{})})),machinePolicy:r.machinePolicy,hasErrorsField:'errors' in r}
writeFileSync(join(reports,'sdk-settings-contract.json'),JSON.stringify(result,null,2)+'\n')
console.log('真实 SDK resolveSettings 返回字段：'+result.keys.join(', '))
