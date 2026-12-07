// Secondary provider-setting diagnostic, only for the approved host and public fixture.
const send = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (String(url) !== 'https://api.fathompeak.cn/v1/chat/completions') throw Error('Unexpected extraction endpoint');
  const body = JSON.parse(init.body);
  body.thinking = {type:'disabled'};
  return send(url,{...init,body:JSON.stringify(body)});
};
