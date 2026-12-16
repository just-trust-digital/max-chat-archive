const {createHash}=require('node:crypto');
const id=require('node:fs').readFileSync(0,'utf8').trim().toLowerCase();
if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw Error('Введите номер обращения в формате UUID.');
console.log(createHash('sha256').update('maxexport/answer/v1/'+id).digest('hex'));
