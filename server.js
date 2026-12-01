
// CalcAura backend: keeps Gemini credentials on the server, never in the APK.
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT || 500);
const PER_MINUTE_LIMIT = Number(process.env.PER_MINUTE_LIMIT || 12);
const MAX_BODY = 32 * 1024;

const hits = new Map();
let dailyCount = 0;
let dayStamp = new Date().toISOString().slice(0,10);

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type':'application/json; charset=utf-8',
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Methods':'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':'Content-Type',
    'Cache-Control':'no-store'
  });
  res.end(body);
}

function rateLimit(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now-t < 60000);

  if (recent.length >= PER_MINUTE_LIMIT) return false;

  recent.push(now);
  hits.set(ip,recent);

  if (hits.size > 5000) {
    for (const [k,v] of hits) {
      if (!v.length || now-v[v.length-1] > 3600000) hits.delete(k);
    }
  }
  return true;
}

async function gemini(contents, systemInstruction) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;

  const payload = {
    contents,
    systemInstruction:{parts:[{text:systemInstruction}]},
    generationConfig:{maxOutputTokens:1800}
  };

  const response = await fetch(endpoint,{
    method:'POST',
    headers:{
      'Content-Type':'application/json',
      'x-goog-api-key':GEMINI_API_KEY
    },
    body:JSON.stringify(payload),
    signal:AbortSignal.timeout(45000)
  });

  const data = await response.json().catch(()=>({}));

  if (!response.ok) {
    const e = new Error(data?.error?.message || `Gemini HTTP ${response.status}`);
    e.status = response.status;
    throw e;
  }

  const reply = (data?.candidates?.[0]?.content?.parts || [])
    .map(p=>p.text || '').join('').trim();

  if (!reply) throw new Error('Gemini returned an empty response');

  return reply;
}

const server = http.createServer(async (req,res) => {
  if (req.method === 'OPTIONS') return send(res,204,{});

  const url = new URL(req.url,`http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health')
    return send(res,200,{ok:true,service:'CalcAura backend'});

  if (req.method === 'GET' && url.pathname === '/api/test') {
    if (!GEMINI_API_KEY)
      return send(res,503,{ok:false,error:'Server admin has not configured GEMINI_API_KEY'});

    try {
      const reply = await gemini(
        [{role:'user',parts:[{text:'Reply only: CalcAura server connected.'}]}],
        'You are a connection test.'
      );
      return send(res,200,{ok:true,model:GEMINI_MODEL,reply});
    } catch(e) {
      return send(res,e.status || 502,{ok:false,error:e.message});
    }
  }

  if (req.method !== 'POST' || url.pathname !== '/api/chat')
    return send(res,404,{error:'Not found'});

  if (!GEMINI_API_KEY)
    return send(res,503,{error:'Online AI server is not configured yet.'});

  if (!rateLimit(req))
    return send(res,429,{error:'इस डिवाइस से बहुत जल्दी requests आई हैं। एक मिनट बाद फिर कोशिश करें।'});

  const today = new Date().toISOString().slice(0,10);

  if (today !== dayStamp) {
    dayStamp=today;
    dailyCount=0;
  }

  if (dailyCount >= DAILY_LIMIT)
    return send(res,429,{error:'आज का free AI usage limit पूरा हो गया है। कल फिर कोशिश करें।'});

  let raw='';

  try {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY)
        return send(res,413,{error:'Request too large'});
    }

    const body=JSON.parse(raw || '{}');

    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 16)
      return send(res,400,{error:'messages must contain 1–16 turns'});

    const contents=body.messages.map(m=>({
      role:m.role === 'model' ? 'model' : 'user',
      parts:[{text:String(m.content || '').slice(0,6000)}]
    }));

    const prompt=String(body.systemPrompt || 'You are CalcAura, a helpful assistant. Reply in the user’s language.').slice(0,3000);

    dailyCount++;

    const reply=await gemini(contents,prompt);

    return send(res,200,{
      ok:true,
      reply,
      model:GEMINI_MODEL,
      remainingDaily:Math.max(0,DAILY_LIMIT-dailyCount)
    });

  } catch(e) {
    const status=e.status || (e instanceof SyntaxError ? 400 : 502);
    return send(res,status,{error:e.message || 'Backend error'});
  }
});

server.listen(PORT,()=>console.log(`CalcAura backend listening on ${PORT}; model=${GEMINI_MODEL}`));
