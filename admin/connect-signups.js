import { claimDelivery, finishDelivery } from './forms.js';

async function connect(env, path, options) {
  const request = new Request('https://serve.timothystl.org' + path, {
    ...options, signal: AbortSignal.timeout(9000), redirect: 'error',
  });
  const response = await env.CONNECT_WORKER.fetch(request);
  if (!response.ok) throw new Error('Connect unavailable');
  return response.json();
}

export async function signupEvents(env) {
  const { events } = await connect(env, '/api/events');
  const today = new Date().toLocaleDateString('sv-SE', {timeZone:'America/Chicago'});
  return events.filter(e => !Number(e.hidden) && !e.roles?.length &&
    (!e.event_date || e.event_date.slice(0,10) >= today))
    .map(e => ({ id:String(e.id), name:e.name, date:e.event_date || '' }));
}

export async function signupIssue(env, blocks) {
  const forms = blocks.filter(b => b.type === 'connectsignup');
  if (!forms.length) return '';
  try {
    const events = await signupEvents(env);
    return forms.every(b => events.some(e => e.id === b.eventId))
      ? '' : 'Choose an open Connect event for each signup form before publishing.';
  } catch {
    return 'Could not check Connect events. Please try again.';
  }
}

export async function signupResponse(request, env) {
  const reply = (body, status=200) => Response.json(body, {status, headers:{
    'Access-Control-Allow-Origin':'https://timothystl.org', 'Cache-Control':'no-store',
  }});
  const invalid = () => reply({error:'Check your name, email, phone and number attending.'},400);
  const closed = () => reply({error:'This event is no longer accepting signups.'},409);
  let receipt;
  try {
    const data = await request.formData();
    const field = key => String(data.get(key) || '').trim();
    const event = field('event_id'), name = field('name'), email = field('email').toLowerCase();
    const phone = field('phone'), count = field('attending');
    if (field('website')) return invalid();
    if (!/^[1-9]\d{0,9}$/.test(event) || !name || name.length > 100 || /[<>\r\n]/.test(name)
        || email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
        || !/^[+()0-9 .-]{7,30}$/.test(phone) || phone.replace(/\D/g,'').length < 7
        || !/^[1-9]\d{0,2}$/.test(count)) return invalid();
    // Only published forms can open a roster. Drafts and retired pages cannot.
    const live = await env.DB.prepare(`SELECT published_blocks FROM pages WHERE status='published'
        AND COALESCE(external_url,'')='' AND published_blocks LIKE '%connectsignup%'
      UNION ALL SELECT published_blocks FROM youth_pages WHERE page_status NOT IN ('hidden','retired') AND published_blocks LIKE '%connectsignup%'`).all();
    if (!live.results.some(row => JSON.parse(row.published_blocks).some(
      b => b.type === 'connectsignup' && b.eventId === event))) return closed();
    if (!(await signupEvents(env)).some(e => e.id === event)) return closed();
    receipt = await claimDelivery(env.DB,'connect-signup',[event,email]);
    if (receipt.duplicate) return receipt.accepted ? reply({existing:true})
      : reply({error:'Your signup is being processed. Please wait a moment.'},409);
    const headers = {'Content-Type':'application/json'};
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) headers['X-Forwarded-For'] = ip;
    const result = await connect(env, '/serve/signup', { method:'POST', headers,
      body:JSON.stringify({event_id:Number(event), name,email,phone, ministry:'events',
        attending:Number(count), notes:'Number attending: ' + count, roles:[], role_ids:[]}),
    });
    if (!result.ok || !result.signup_id) throw new Error('Unconfirmed signup');
    await finishDelivery(env.DB,receipt,true);
    return reply({existing:!!result.already_signed_up});
  } catch {
    if (receipt?.claim) await finishDelivery(env.DB,receipt,false).catch(()=>{});
    return reply({error:'We could not confirm your signup. Please retry or call the office.'},503);
  }
}
