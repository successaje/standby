const fs = require('fs');
const { contract } = require('@stellar/stellar-sdk');
const want = process.argv.slice(2);
for (const [name, rel] of Object.entries(require('./wasms.json'))) { const p = require('path').resolve(__dirname, rel);
  const spec = contract.Spec.fromWasm(fs.readFileSync(p));
  const fns = spec.funcs().filter(f => want.length === 0 || want.includes(String(f.name)));
  console.log(`== ${name}:\n  ` + fns.map(f => `${f.name}(${f.inputs.map(i => i.name + ':' + (typeof i.type === 'string' ? i.type : JSON.stringify(i.type))).join(', ')})`).join('\n  '));
}
