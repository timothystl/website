// CHROME_PATH=/path/to/chrome node test/weekly-planner.test.mjs
// Real planner UI with in-memory events, no Google or email calls.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { issueWeek } from '../admin/communications.js';
const {chromium}=createRequire(import.meta.url)('playwright');
const template=await readFile(new URL('../admin/communications.html',import.meta.url),'utf8');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--no-proxy-server','--disable-gpu']});
try {
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(5000);
  const model={week:issueWeek('2027-01-10'),complete:true,items:[],news:[],events:[10,17].map(d=>({
    title:'Worship '+d,start:'2027-01-'+d+'T09:00:00',end:'2027-01-'+d+'T10:00:00',
    recurring:true,source:'g:church:worship_'+d
  }))};
  await page.route('**/*',route=>{
    const req=route.request();
    if(req.method()==='POST'){
      const data=req.postDataJSON();
      return route.fulfill({json:{...data,id:data.id||'sample-'+data.kind,revision:data.revision+1}});
    }
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+
      template.replace('/*PLANNER_MODEL*/',JSON.stringify(model))});
  });
  await page.goto('https://planner.example/communications');
  const click=name=>page.click('[data-action="'+name+'"]');
  await click('event/0');
  await page.fill('[name=body]','Invitation & details');
  await page.click('dialog summary');
  await click('fill');
  await page.uncheck('[data-day="2027-01-10"] [value=email]');
  assert.equal(await page.locator('.dates input:checked').count(),7);
  await page.click('dialog button[type=submit]');
  await page.locator('dialog').waitFor({state:'hidden'});
  await click('Newsletter');
  assert.match(await page.innerText('pre'),/Worship 17/);
  assert.doesNotMatch(await page.innerText('pre'),/Invitation/);
  await click('Bulletin');
  assert.match(await page.innerText('pre'),/Invitation & details/);
  assert.doesNotMatch(await page.innerText('pre'),/Worship 17/);
  const downloading=page.waitForEvent('download',{timeout:6000});
  await click('word');
  const file=await downloading;
  assert.equal(file.suggestedFilename(),'Bulletin-2027-01-10.docx');
  const doc=await readFile(await file.path());
  assert.equal(doc.readUInt32LE(0),0x04034b50);
  assert.ok(doc.includes('Invitation &amp; details'));
  await click('Calendar');
  await page.uncheck('[data-event="0"][data-channel=email]');
  await page.waitForSelector('[role=status]:not(:empty)');
  await click('Newsletter');
  assert.doesNotMatch(await page.innerText('pre'),/Worship 10/);
  assert.match(await page.innerText('pre'),/Worship 17/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  console.log('Weekly planner mobile scheduling, occurrence exclusion and Word export passed');
} finally {await browser.close();}
