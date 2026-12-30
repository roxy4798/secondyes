
const $=id=>document.getElementById(id);
const E=window.SecondYesEngine, D=window.SecondYesData, S=window.SecondYesSigner;
const policy=E.createPolicy(D.policy);
const HOLD_SECS=15*60; /* exactly 900 seconds */
const decision=E.createDecision(Object.assign({},D.decision),Math.floor(Date.now()/1000)+HOLD_SECS);
let ownerKey=null, receipt=null, ownerKeyPromise=null;
/* One shared key load: init, approve and Judge must not race three
   parallel key creations on a slow first visit. */
function ensureOwnerKey(){
  if(ownerKey)return Promise.resolve(ownerKey);
  if(!ownerKeyPromise)ownerKeyPromise=S.loadOrCreateOwnerKey().then(k=>{ownerKey=k;return k;});
  return ownerKeyPromise;
}
const money=c=>"$"+(c/100).toFixed(2);
/* Queue is rendered from the sample data + policy engine, with honest demo states. */
let queueFilter="all";
const queueDone={}; // request id -> "approved"|"stopped"|"expired" in this sample session
/* H1: state is kept per request id. A request that was answered (or whose
   hold already started) is restored exactly as it was: same expiry, same
   answer, same receipt. Loading it again never revives it and never
   restarts its timer. The groceries hold starts once, here. */
const decisionsById={};
decisionsById[D.decision.id]={req:Object.assign({},D.decision),state:"pending",decided:null,expiry:decision.expiry,receipt:null,note:null,answeredAt:null};
let currentReqId=D.decision.id; /* which request the decision card shows */
/* M5: server/engine codes never reach the reader. Plain words only;
   the raw code stays in the console for debugging. */
const PLAIN_ERRORS={
 "receipt-expired":"it has expired","expired":"time ran out",
 "terms-tampered":"it was changed after signing","bad-signature":"it was changed after signing",
 "nonce-replay":"this yes was already used","nonce-store-failed":"this device could not save the used-yes record",
 "bad-terms-schema":"it is incomplete or not a SecondYes receipt","bad-receipt-schema":"it is incomplete or not a SecondYes receipt",
 "fingerprint-mismatch":"the signing key does not match","bad-fingerprint":"the signing key does not match",
 "bad-public-key":"the signing key does not match","bad-key-or-signature":"the signing key does not match",
 "invalid-terms":"the payment details are not valid","invalid-decision":"the payment details are not valid",
 "invalid-request":"the payment details are not valid","reason-required":"a reason is needed first",
 "already-approved":"this request was already answered","already-denied":"this request was already answered",
 "already-expired":"this request already expired","invalid-verdict":"that answer is not yes or no",
 "not-a-sandbox-quote":"it is not one of the sample quotes",
 "expiry-too-far-for-sandbox-execute":"its expiry is too far ahead for the sandbox",
 "unknown-sandbox-quote":"it is not one of the sample quotes",
 "testnet-execute-failed":"the backend could not finish the testnet transfer",
 "testnet-rpc-unreachable":"the testnet did not answer",
 "signature did not verify":"the signature did not check out on this device",
 "price-changed":"the price changed","above-limit":"it is over your $50 limit","new-payee":"the payee is new"};
function plainError(code){return PLAIN_ERRORS[code]||"it did not pass the check";}
const reqWord=n=>n===1?"request":"requests";
const needWord=n=>n===1?"needs":"need";
function renderQueue(filter){
  queueFilter=filter||queueFilter;
  const q=$("queue"); q.replaceChildren();
  /* Queue rows read the saved per-request state, so a moved price or an
     answer shows the same amount here, on the card, and in history. */
  const rows=D.queue.map(r=>{const saved=decisionsById[r.id];const req=saved?saved.req:r;
    return {request:req,verdict:E.evaluate(policy,req),done:queueDone[r.id]||null};});
  const reviewCount=rows.filter(x=>x.verdict.action!=="auto"&&!x.done).length;
  const autoCount=rows.filter(x=>x.verdict.action==="auto").length;
  const answeredCount=rows.filter(x=>x.done==="approved"||x.done==="stopped").length;
  const expiredCount=rows.filter(x=>x.done==="expired").length;
  const doneCount=answeredCount+expiredCount;
  $("queueSummary").textContent=(reviewCount===0?"No more requests need your yes":reviewCount+" more "+reqWord(reviewCount)+" "+needWord(reviewCount)+" your yes")+" · "+autoCount+" already paid under your rules"+(answeredCount?" · "+answeredCount+" answered by you":"")+(expiredCount?" · "+expiredCount+" expired unpaid":"");
  document.querySelectorAll(".nav-badge").forEach(b=>{b.textContent=String(reviewCount);b.hidden=reviewCount===0;});
  document.querySelectorAll("[data-queue-filter] b").forEach(()=>{});
  const fc={all:rows.length,review:reviewCount,auto:autoCount+doneCount};
  document.querySelectorAll("[data-queue-filter]").forEach(btn=>{const n=btn.querySelector("b");if(n)n.textContent=String(fc[btn.dataset.queueFilter]??"");});
  document.querySelectorAll("[data-queue-filter]").forEach(btn=>{
    const active=btn.dataset.queueFilter===queueFilter;
    btn.classList.toggle("active",active); btn.setAttribute("aria-pressed",String(active));
  });
  const visible=rows.filter(x=>queueFilter==="all"||(queueFilter==="review"&&x.verdict.action!=="auto"&&!x.done)||(queueFilter==="auto"&&(x.verdict.action==="auto"||x.done)));
  visible.forEach(({request:r,verdict:v,done},index)=>{
    const row=document.createElement("article"); row.className="q is-entering"; row.style.animationDelay=(index*45)+"ms";
    row.dataset.action=v.action;
    const face=document.createElement("span"); face.className="face"; face.setAttribute("aria-hidden","true"); const faceArt=document.createElement("img"); faceArt.src=v.action==="auto"?"assets/mascot.p62-20261230.svg":"assets/mascot.p62-20261230.svg"; faceArt.alt=""; face.appendChild(faceArt);
    const mid=document.createElement("div"); mid.className="q-copy";
    const b=document.createElement("b"); b.textContent=r.title;
    const p=document.createElement("p");
    const orig=D.queue.find(x=>x.id===r.id);
    p.textContent="“"+r.say+"”"+(orig&&r.amountCents!==orig.amountCents?" Price has since moved to "+money(r.amountCents)+".":"");
    mid.append(b,p);
    const tag=document.createElement("span"); tag.className="tag"+(v.action==="auto"?" auto":"");
    tag.textContent=done?(done==="approved"?"You approved":done==="expired"?"Expired":"You stopped it"):v.action==="auto"?"Handled by rule":"Needs your yes";
    const amt=document.createElement("span"); amt.className="amt"; amt.textContent=money(r.amountCents);
    row.append(face,mid,tag,amt);
    if(v.action!=="auto"&&!done){
      const btn=document.createElement("button"); btn.type="button"; btn.className="qbtn";
      btn.textContent="Review"; btn.setAttribute("aria-label","Review "+r.title+" "+money(r.amountCents));
      btn.addEventListener("click",()=>loadDecision(r)); row.appendChild(btn);
    } else {
      const doneEl=document.createElement("span"); doneEl.className="q-done"; doneEl.textContent=done?"✓ Done":"✓ Auto"; doneEl.setAttribute("role","img"); doneEl.setAttribute("aria-label",done?(done==="expired"?"Expired in this sample, nothing was paid":"Answered by you in this sample"):"Already paid under your rules"); row.appendChild(doneEl);
    }
    q.appendChild(row);
  });
  if(!visible.length){const empty=document.createElement("div");empty.className="q-empty";const art=document.createElement("img");art.src="assets/mascot.p62-20261230.svg";art.alt="";art.setAttribute("aria-hidden","true");const copy=document.createElement("span");copy.textContent="No requests in this view.";empty.append(art,copy);q.appendChild(empty);}
  syncStaticCopy();
}
/* M1 + P3-5: hero, waiting heading, history rows and the bell label all
   read from the same state as the queue, so the page never says "waiting"
   in one place and "answered" in another. */
function syncStaticCopy(){
  const g=decisionsById[D.decision.id];
  const gState=g?g.decided:null, gAmt=g?g.req.amountCents:D.decision.amountCents;
  const reviewCount=D.queue.filter(r=>E.evaluate(policy,r).action!=="auto"&&!queueDone[r.id]).length;
  const queueLine=reviewCount===0?"No more requests are waiting in the queue below.":reviewCount+" more "+reqWord(reviewCount)+" "+(reviewCount===1?"is":"are")+" in the queue below.";
  const eyebrow=$("heroEyebrow"),eyebrowAmt=$("heroEyebrowAmount"),kicker=$("heroKicker"),cta=$("heroCta"),trustRest=$("heroTrustRest");
  if(eyebrow)eyebrow.textContent=gState==="yes"?"01 · GROCERIES APPROVED":gState==="no"?"01 · GROCERIES STOPPED":gState==="expired"?"01 · GROCERIES EXPIRED":"01 · ONE PAYMENT ON HOLD";
  /* Proof strip, flow step 01 and the waiting aside follow the same
     groceries/queue state as the card, so no number goes stale after
     a price move, an answer, or an expiry. */
  const gQuote=g?g.req.quotedCents:D.decision.quotedCents;
  const proofAmt=$("proofAmount"),proofAmtLabel=$("proofAmountLabel"),proofDiff=$("proofDiff"),proofDiffLabel=$("proofDiffLabel"),proofHold=$("proofHoldLabel");
  if(proofAmt)proofAmt.textContent=money(gAmt);
  if(proofAmtLabel)proofAmtLabel.textContent=gState==="yes"?"groceries total you approved":gState==="no"?"groceries total you stopped":gState==="expired"?"groceries total that expired unpaid":"groceries total waiting for your yes";
  if(proofDiff)proofDiff.textContent=money(Math.abs(gAmt-gQuote));
  if(proofDiffLabel)proofDiffLabel.textContent=(gAmt>=gQuote?"how much the groceries price went up":"how much the groceries price went down")+(gState?" before the hold ended":"");
  if(proofHold)proofHold.textContent=gState?"was the hold length, from when the request was put on hold":"from when a request is put on hold, to answer before it cancels";
  const flowHere=$("flowHere");
  if(flowHere)flowHere.textContent="It collects the payee, the tool it will use, and the exact total. Here: "+(g?g.req.payee:D.decision.payee)+", "+(g?g.req.tool:D.decision.tool)+", "+money(gAmt)+(gState==="yes"?", which you approved in this sample.":gState==="no"?", which you stopped in this sample.":gState==="expired"?", which expired unpaid in this sample.":".");
  const waitingAside=$("waitingAside");
  if(waitingAside){
    const qAnswered=D.queue.filter(r=>queueDone[r.id]==="approved"||queueDone[r.id]==="stopped").length;
    const qExpired=D.queue.filter(r=>queueDone[r.id]==="expired").length;
    waitingAside.textContent="The groceries above plus these 3 sample requests make 4 in total. "
      +(reviewCount===0?"None here is still waiting for you.":reviewCount+" here "+(reviewCount===1?"stopped":"stopped")+" for you.")
      +(qAnswered?" "+qAnswered+" here "+(qAnswered===1?"was":"were")+" answered by you.":"")
      +(qExpired?" "+qExpired+" here expired unpaid.":"")
      +" One, the $18.00 design tool renewal, matched your rules and went through. A queue request’s 15-minute hold starts when you first open it.";
  }
  const tryPriceText=$("tryPriceText"), curEntry=decisionsById[currentReqId];
  if(tryPriceText&&curEntry)tryPriceText.textContent=curEntry.decided==="yes"
    ?"You said yes to "+money(curEntry.req.amountCents)+". Move the price by $0.01: the agent must ask again."
    :"Say yes to "+money(curEntry.req.amountCents)+" first if you like. Then move the price by $0.01: the agent must ask again.";
  if(eyebrowAmt)eyebrowAmt.textContent=money(gAmt);
  if(kicker)kicker.textContent=(gState==="yes"?"You approved the groceries in this sample. ":gState==="no"?"You stopped the groceries. ":gState==="expired"?"The groceries hold expired and the order was cancelled. ":"This one payment is waiting for your answer. ")+queueLine;
  if(cta&&cta.firstChild)cta.firstChild.textContent=gState==="yes"?"See your answer: "+money(gAmt)+" approved ":gState==="no"?"See your answer: "+money(gAmt)+" stopped ":gState==="expired"?"See the expired hold: "+money(gAmt)+" ":"Answer: pay "+money(gAmt)+" or stop it ";
  if(trustRest)trustRest.textContent=gState==="yes"?"You said yes in this sample and signed a receipt. No real payment was sent.":gState==="no"?"You stopped it. Nothing will be paid.":gState==="expired"?"The hold expired and the order was cancelled. Nothing was paid.":"It stays on hold until you answer.";
  const wt=$("waitingTitle");
  if(wt){const em=document.createElement("em");em.textContent="your yes";
    wt.replaceChildren(document.createTextNode((reviewCount===0?"No more requests need ":reviewCount+" more "+reqWord(reviewCount)+" "+needWord(reviewCount)+" ")),em);}
  const hl=$("howWaitingLink");
  if(hl)hl.firstChild.textContent=reviewCount===0?"See the queue: nothing is waiting for you ":"See the "+reviewCount+" more "+reqWord(reviewCount)+" waiting for you ";
  const bell=$("bellBtn");
  const bellCount=reviewCount+(gState?0:1);
  if(bell)bell.setAttribute("aria-label",bellCount===0?"Waiting for you: no requests need your yes":"Waiting for you: "+bellCount+" "+reqWord(bellCount)+" "+needWord(bellCount)+" your yes");
  /* One history line per queue request, rewritten from its saved state.
     Answering never adds a second line, and a price move that cancels
     a price move puts the line back to waiting at the new amount. */
  [D.decision,...D.queue].forEach(r=>{
    const saved=decisionsById[r.id], req=saved?saved.req:r, done=r.id===D.decision.id?(saved&&saved.decided==="yes"?"approved":saved&&saved.decided==="no"?"stopped":saved&&saved.decided==="expired"?"expired":null):queueDone[r.id]||null;
    const row=document.querySelector('[data-history-id="'+r.id+'"] [data-history-text]');
    if(!row)return;
    if(done==="approved")row.textContent="You approved the "+money(req.amountCents)+" "+req.title.toLowerCase()+" in this sample. A receipt was signed on this device. No real payment was sent.";
    else if(done==="stopped")row.textContent="You stopped the "+money(req.amountCents)+" "+req.title.toLowerCase()+" in this sample."+(saved&&saved.note?" Reason: “"+saved.note+"”.":"")+" No payment was sent.";
    else if(done==="expired")row.textContent="Expired: the "+money(req.amountCents)+" "+req.title.toLowerCase()+" hold ran out in this sample. Nothing was paid.";
    else{
      const v=E.evaluate(policy,req), parts=[];
      if(v.reasons.includes("above-limit"))parts.push("It is over your $50 limit.");
      if(v.reasons.includes("new-payee"))parts.push("The payee is new.");
      if(v.reasons.includes("price-changed"))parts.push("The price rose "+money(Math.abs(req.amountCents-req.quotedCents))+" from the "+money(req.quotedCents)+" quote.");
      row.textContent="Waiting for you: "+money(req.amountCents)+" "+req.title.toLowerCase()+"."+(parts.length?" "+parts.join(" "):"");
    }
  });
}
document.querySelectorAll("[data-queue-filter]").forEach(btn=>btn.addEventListener("click",()=>renderQueue(btn.dataset.queueFilter)));
renderQueue("all");
/* The yes button and card title use the verb of the request itself:
   pay groceries, refund a customer, rebook a flight. The groceries
   label stays exactly "Yes, pay $9.80" at the sample total. */
function approveVerb(req){return req&&req.tool==="stripe.refund"?"refund":req&&req.tool==="travel.rebook"?"rebook":"pay";}
function approveLabel(req,cents){return "Yes, "+approveVerb(req)+" "+money(cents);}
function decisionTitleFor(req){
  if(req.tool==="stripe.refund")return "Refund "+req.payee+"?";
  if(req.tool==="travel.rebook")return "Rebook with "+req.payee+"?";
  return "Pay "+req.payee+"?";
}
function statusLabelFor(req,state){
  const name=req&&req.id===D.decision.id?"GROCERIES":String((req&&req.title)||"REQUEST").toUpperCase();
  return name+" "+state;
}
function updateHeaderStatus(label,amount,variant){
  const pill=document.querySelector(".statuspill"); if(!pill)return;
  pill.classList.remove("is-approved","is-stopped","is-expired"); if(variant)pill.classList.add(variant);
  const l=pill.querySelector("[data-status-label]"),a=pill.querySelector("[data-status-amount]");
  if(l)l.textContent=label; if(a&&amount)a.textContent=amount;
  pill.setAttribute("aria-label",label+" "+(amount||""));
}
function updateTerms(r){
  if(!r)return;
  $("termPayee").textContent=r.payee||"—"; $("termTool").textContent=r.tool||"—";
  $("termQuote").textContent=money(r.quotedCents||0); $("termAmount").textContent=money(r.amountCents||0);
  const expiry=new Date((decision.expiry||Math.floor(Date.now()/1000))*1000);
  $("termExpiry").textContent=new Intl.DateTimeFormat(undefined,{hour:"2-digit",minute:"2-digit",second:"2-digit"}).format(expiry);
}
/* deterministic frame replay: the mascot moves through a small, consistent mood set */
const mascotAssets={calm:"assets/mascot.p62-20261230.svg",thinking:"assets/mascot.p62-20261230.svg",alert:"assets/mascot.p62-20261230.svg",celebrate:"assets/mascot.p62-20261230.svg",stop:"assets/mascot.p62-20261230.svg"};
function setMascotMood(mood){const img=$("orb");if(!img||img.dataset.mood===(mood||"calm"))return;img.src=mascotAssets[mood]||mascotAssets.calm;img.dataset.mood=mood||"calm";}
/* One plain "why" sentence per request, built from its saved amounts.
   Queue requests carry their cause in the data; no leading space, and
   the numbers always match the card after a price move. */
function whyFor(req){
  const diff=req.amountCents-req.quotedCents, parts=[];
  if(req.id===D.decision.id){
    /* The oats explain the first $0.80. After a price move the extra
       cents are named too, so the sentence always sums to the total. */
    const baseDiff=D.decision.amountCents-D.decision.quotedCents, extra=diff-baseDiff;
    parts.push("Two bags of oats rose from $4.50 to $4.90 each"+(extra>0?", and the total then moved up another "+money(extra):extra<0?", and the total then moved down "+money(-extra):"")+", so your agent stopped because the price changed.");
  }
  else if(req.why){parts.push(req.why);const v=E.evaluate(policy,req),rs=[];if(v.reasons.includes("above-limit"))rs.push(money(req.amountCents)+" is over your $50 limit");if(v.reasons.includes("new-payee"))rs.push(req.payee+" is a new payee");if(v.reasons.includes("price-changed"))rs.push("the price changed from "+money(req.quotedCents)+" to "+money(req.amountCents));if(rs.length)parts.push(rs.join("; ").replace(/^./,c=>c.toUpperCase())+". Your rule says this needs your yes.");}
  parts.push("Nothing has been paid.");
  return parts.join(" ");
}
/* One verdict sentence built from evaluate() every time, never read back
   from a hidden DOM node that may still be empty on first load. */
function verdictWhyFor(req){
  const v=E.evaluate(policy,req), parts=[];
  if(v.reasons.includes("above-limit"))parts.push(money(req.amountCents)+" is over your $50 limit");
  if(v.reasons.includes("new-payee"))parts.push(req.payee+" is a new payee");
  if(v.reasons.includes("price-changed"))parts.push("the price changed from "+money(req.quotedCents)+" to "+money(req.amountCents));
  return (parts.length?parts.join("; ").replace(/^./,c=>c.toUpperCase()):"Your rules stop this one")+". Your rule says this needs your yes.";
}
const frames=[
 {until:25,cls:"",mood:"calm",say:"Looking for your usual oats.",sub:"$9.00 so far. Not paid.",cap:"Replay, frames 0 to 25: the agent does the shopping."},
 {until:50,cls:"",mood:"thinking",say:"Got everything. Total $9.00, same as last week.",sub:"Checking the final price.",cap:"Replay, frames 26 to 50: the agent checks the total again."},
 {until:70,cls:"waiting",mood:"alert",say:"Wait. The oats just went up to $4.90.",sub:"So the agent stops and asks you.",cap:"Replay, frames 51 to 70: the price moves and the agent stops."},
 {until:90,cls:"waiting",mood:"thinking",say:"New total is $9.80. Should I pay it?",sub:"Nothing has been paid.",cap:"Replay, frames 71 to 90: the agent waits for you. The decision card shows the current total."}
];
let frame=0,playing=false; /* replay never autoplays inside a closed details */
function renderFrame(f){
  frame=f;
  const s=frames.find(x=>f<=x.until)||frames[3];
  $("orb").className="orb "+s.cls; setMascotMood(s.mood);
  $("bubble").firstChild.textContent=s.say;
  $("bubbleSub").textContent=s.sub;
  $("caption").textContent=s.cap;
  $("fno").textContent="frame "+f+"/90";
  $("scrub").value=f; $("scrub").style.setProperty("--p",(f/90*100)+"%");
  $("scrub").setAttribute("aria-valuetext","Frame "+f+" of 90, "+s.say);
}
const reducedMotion=matchMedia("(prefers-reduced-motion: reduce)").matches;
let replayVisible=true;
if("IntersectionObserver" in window){
  const replayObserver=new IntersectionObserver(entries=>{replayVisible=!!entries[0]?.isIntersecting;},{threshold:.08});
  replayObserver.observe(document.querySelector(".stage"));
}
if(!reducedMotion) setInterval(()=>{ const stage=document.querySelector("details.stage"); if(playing&&stage&&stage.open&&replayVisible&&!document.hidden){ renderFrame(frame>=90?0:frame+1); } },105);
{ const stage=document.querySelector("details.stage");
  if(stage)stage.addEventListener("toggle",()=>{
    if(stage.open){ renderFrame(0); if(!reducedMotion){playing=true;syncPlay();} }
    else { playing=false; syncPlay(); }
  }); }
function syncPlay(){ $("playBtn").textContent=playing?"❚❚":"▶"; $("playBtn").setAttribute("aria-pressed",String(playing)); $("playBtn").setAttribute("aria-label",playing?"Pause the replay":"Play the replay"); }
$("playBtn").onclick=()=>{ if(reducedMotion){ renderFrame(frame>=90?0:frame+10); return; } playing=!playing; syncPlay(); };
$("scrub").oninput=e=>{ playing=false; syncPlay(); renderFrame(+e.target.value); };

/* decision */
function setStages(n,label){const ids=["stageYes","stageSign","stageReceipt"];const cur=Math.max(2,Math.min(n,5));ids.forEach((id,i)=>{const el=$(id);if(!el)return;el.className=i+2<cur?"done":i+2===cur?"now":"";if(i+2===cur)el.setAttribute("aria-current","step");else el.removeAttribute("aria-current");});if(label&&$("stageYes"))$("stageYes").textContent=label;}
let decided=null,total=decision.req.amountCents/100,signing=false,asking=false;
function snapshotDecision(){
  const id=decision.req.id; if(!id)return;
  const prev=decisionsById[id];
  decisionsById[id]={req:Object.assign({},decision.req),state:decision.state,decided:decided,expiry:decision.expiry,receipt:receipt,note:decision.note,
    answeredAt:decided?(prev&&prev.decided===decided&&prev.answeredAt?prev.answeredAt:new Date().toISOString()):null};
}
function lockButtons(){ $("approve").disabled=true; $("deny").disabled=true; const n=$("note"); if(n)n.disabled=true; }
function loadDecision(r){
  if(signing) return;
  snapshotDecision(); /* keep the request we are leaving exactly as it is */
  const saved=r.id?decisionsById[r.id]:null;
  const req=saved?Object.assign({},saved.req):Object.assign({},r);
  decision.req=req;
  if(saved){ /* answered or already counting down: restore, never revive */
    decision.state=saved.state; decision.note=saved.note; decision.expiry=saved.expiry;
    decided=saved.decided; receipt=saved.receipt;
  } else { /* first time this request is loaded: its one expiry starts now */
    decision.state="pending"; decision.note=null;
    decision.expiry=Math.floor(Date.now()/1000)+HOLD_SECS; decided=null; receipt=null;
    snapshotDecision();
  }
  total=req.amountCents/100;
  currentReqId=req.id||D.decision.id;
  updateTerms(req);
  $("termsPanel").open=false;
  playing=false; syncPlay(); renderFrame(90);
  $("whoText").textContent=req.title;
  $("decisionTitle").textContent=decisionTitleFor(req);
  $("oldTotal").textContent=money(req.quotedCents);var nt=$("nowTotal");if(nt)nt.textContent=money(req.amountCents);
  $("total").textContent=money(req.amountCents);
  const diff=req.amountCents-req.quotedCents;
  $("diffBadge").textContent=diff===0?"same price":(diff>0?"+":"-")+"$"+Math.abs(diff/100).toFixed(2)+(diff>0?" more":" less");
  $("whyText").textContent=whyFor(req);
  $("verdictWhy").textContent=verdictWhyFor(req);
  $("approve").textContent=approveLabel(req,req.amountCents);
  $("result").className="result"; $("resultText").textContent=""; $("resultMascot").hidden=true;
  $("receipt").className="result receipt-result"; $("receiptText").textContent=""; $("receiptMascot").hidden=true; $("receiptActions").hidden=true;
  $("note").classList.remove("show"); $("noteLabel").classList.remove("show"); $("note").value="";
  const back=$("decisionBack"); if(back)back.textContent=(req.id&&D.decision&&req.id!==D.decision.id)?"← Back to groceries":"← Home";
  if(!decided)updateHoldUI(); /* a restored hold whose time already ran out expires here, once */
  if(decided==="yes"){
    lockButtons(); $("decision").classList.add("is-complete"); $("holdState").textContent="SIGNED · SAMPLE";
    updateHeaderStatus(statusLabelFor(req,"SIGNED"),money(req.amountCents),"is-approved"); setStages(5,"Your yes");
    setMascotMood("celebrate"); $("orb").className="orb happy";
    $("bubble").firstChild.textContent="Your yes is signed for "+money(req.amountCents)+".";
    $("bubbleSub").textContent="Your receipt is ready below. No real payment was sent.";
    $("caption").textContent="You already answered this request in this sample session. Reloading starts a fresh sample.";
    showResult("Approved and signed: "+money(req.amountCents)+". Your receipt is ready and already filled into the checker in section 07. No real payment was sent.");
    showReceipt("Receipt signed for "+money(req.amountCents)+" to "+req.payee+". It is already filled into the checker in section 07. No real payment was sent.");
    if(receipt){ $("receiptActions").hidden=false; $("verifyInput").value=JSON.stringify(receipt); }
  } else if(decided==="no"){
    lockButtons(); $("decision").classList.add("is-complete"); $("holdState").textContent="STOPPED · SAMPLE";
    updateHeaderStatus(statusLabelFor(req,"STOPPED"),money(req.amountCents),"is-stopped"); setStages(1,"Stopped");
    setMascotMood("stop"); $("orb").className="orb stopped";
    $("bubble").firstChild.textContent="Stopped. This request will not be paid.";
    $("bubbleSub").textContent="Your reason is saved with this sample decision.";
    $("caption").textContent="You already answered this request in this sample session. Reloading starts a fresh sample.";
    if(decision.note){ $("note").classList.add("show"); $("noteLabel").classList.add("show"); $("note").value=decision.note; }
    showResult("Stopped. No payment was sent."+(decision.note?" Your reason: \u201c"+decision.note+"\u201d. It is saved with this sample decision.":""),true,"stop");
  } else if(decided==="expired"){
    lockButtons(); $("decision").classList.add("is-complete"); $("holdState").textContent="EXPIRED · CANCELLED";
    updateHeaderStatus(statusLabelFor(req,"EXPIRED"),money(req.amountCents),"is-stopped"); setStages(1,"Expired");
    setMascotMood("alert"); $("orb").className="orb stopped";
    $("bubble").firstChild.textContent="Time ran out. This request was cancelled.";
    $("bubbleSub").textContent="Nothing was paid, and a new price does not bring it back.";
    $("caption").textContent="This hold already expired in this sample session. Reloading starts a fresh sample.";
    showResult("Time ran out. The order was cancelled and nothing was paid.",true);
  } else {
    $("decision").classList.remove("is-complete"); $("holdState").textContent="CANCELS WHEN TIME RUNS OUT";
    updateHeaderStatus(statusLabelFor(req,"HELD"),money(req.amountCents)); setStages(2,"Your yes");
    $("approve").disabled=false; $("deny").disabled=false; $("note").disabled=false;
    setMascotMood("thinking"); $("orb").className="orb waiting";
    if(req.id===D.decision.id){
      $("bubble").firstChild.textContent="New total is "+money(req.amountCents)+". Should I pay it?";
      $("bubbleSub").textContent="Nothing has been paid. It is waiting for your answer.";
      $("caption").textContent="This is the sample order from the replay. Answer it on this screen.";
    } else {
      $("bubble").firstChild.textContent="Loaded from the queue: "+req.title+".";
      $("bubbleSub").textContent="Nothing is paid yet. It is waiting for your answer.";
      $("caption").textContent="This request came from the sample queue below. Check the amount before you answer.";
    }
  }
  updateHoldUI(); syncStaticCopy();
  goToSection("decision",true);
}
function addHistory(text,bad){
  const li=document.createElement("li");
  const dot=document.createElement("span"); dot.className="dot"+(bad?" red":"");
  const span=document.createElement("span"); span.textContent=text;
  li.append(dot,span); $("histList").prepend(li);
}
function showResult(message,bad,mood,focusResult){
  const r=$("result"),icon=$("resultMascot"),copy=$("resultText");
  copy.textContent=message; icon.src=mascotAssets[mood]||(bad?mascotAssets.alert:mascotAssets.celebrate); icon.hidden=false;
  r.className="result show"+(bad?" bad":"");
  if(focusResult){
    /* The Yes/No button was just disabled, which drops focus to body.
       Move focus to the result and scroll it clear of the mobile dock. */
    requestAnimationFrame(()=>{
      const dock=document.querySelector(".mobilenav");
      const dockTop=dock&&getComputedStyle(dock).display!=="none"?dock.getBoundingClientRect().top:window.innerHeight;
      const rect=r.getBoundingClientRect();
      if(rect.bottom>dockTop-8)window.scrollBy(0,rect.bottom-(dockTop-12));
      else if(rect.top<70)window.scrollBy(0,rect.top-84);
      r.focus({preventScroll:true});
    });
  }
}
function showReceipt(message,bad){
  const r=$("receipt"),icon=$("receiptMascot"),copy=$("receiptText");
  copy.textContent=message; icon.src=bad?mascotAssets.alert:mascotAssets.celebrate; icon.hidden=false;
  r.className="result receipt-result show"+(bad?" bad":"");
}
$("approve").onclick=async()=>{
  if(decided||signing) return; signing=true; $("deny").disabled=true;
  if(E.expire(decision,Math.floor(Date.now()/1000))){ markExpired(false);
    showResult("Time ran out before your yes. The order was cancelled and nothing was paid.",true); signing=false; return; }
  $("approve").disabled=true;
  try{
    ownerKey=await ensureOwnerKey();
    const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(x=>x.toString(16).padStart(2,"0")).join("");
    const terms=E.makeTerms(decision.req,decision.expiry,nonce);
    const canonical=E.canonicalTerms(terms);
    const signature=await S.signTerms(ownerKey,canonical);
    const valid=await S.verifyTerms(ownerKey.publicKeyB64,canonical,signature);
    if(!valid) throw new Error("signature did not verify");
    const spent=await S.spendNonce(nonce);
    if(!spent.ok) throw new Error(spent.error);
    const r=E.decide(decision,"yes",null,Math.floor(Date.now()/1000));
    if(!r.ok) throw new Error(r.error);
    decided="yes"; lockButtons(); setStages(5); updateHeaderStatus(statusLabelFor(decision.req,"SIGNED"),money(decision.req.amountCents),"is-approved");
    $("decision").classList.add("is-complete"); $("holdState").textContent="SIGNED · SAMPLE";
    receipt={v:2,terms,canonical,signature,publicKeyB64:ownerKey.publicKeyB64,fingerprint:ownerKey.fingerprint,createdAt:new Date().toISOString()};
    $("receiptActions").hidden=false;
    $("verifyInput").value=JSON.stringify(receipt);
  }catch(e){
    /* fail closed: no yes recorded, no paying bubble, decision stays pending */
    signing=false; $("approve").disabled=false; $("deny").disabled=false;
    console.error("signing failed",e);
    showResult("Signing failed: "+plainError(e&&e.message)+". Nothing was approved and nothing has been paid. You can try again.",true);
    return;
  }
  signing=false; playing=false; syncPlay(); renderFrame(90);
  setMascotMood("celebrate"); $("orb").className="orb happy";
  $("bubble").firstChild.textContent="Your yes is signed for $"+total.toFixed(2)+".";
  $("bubbleSub").textContent="Your receipt is ready below. No real payment was sent.";
  showResult("Approved and signed: $"+total.toFixed(2)+". Your receipt is ready and already filled into the checker in section 07. No real payment was sent.",false,null,true);
  showReceipt("Receipt signed for $"+total.toFixed(2)+" to "+decision.req.payee+". It is already filled into the checker in section 07. No real payment was sent.");
  if(decision.req.id)queueDone[decision.req.id]="approved"; snapshotDecision(); renderQueue(); updateHoldUI();
  /* Every request, groceries included, already has its one history
     line (REQ-1042 in the page), rewritten by syncStaticCopy.
     Adding another line here would double it. */
};
$("deny").onclick=()=>{
  if(decided||signing) return;
  const note=$("note");
  if(!note.classList.contains("show")){ note.classList.add("show"); $("noteLabel").classList.add("show"); note.focus();
    showResult("Add a short reason, then press \u201cNo, stop it\u201d again.",true); return; }
  if(!note.value.trim()){ showResult("Add a short reason first. It is saved with this sample decision.",true); return; }
  const r=E.decide(decision,"no",note.value,Math.floor(Date.now()/1000));
  if(!r.ok){ if(r.error==="expired"){markExpired(false);showResult("Time ran out. The order was cancelled and nothing was paid.",true);}
    else showResult("That no was not recorded: "+plainError(r.error)+". Nothing has been paid.",true); return; }
  decided="no"; lockButtons(); setStages(1,"Stopped"); updateHeaderStatus(statusLabelFor(decision.req,"STOPPED"),money(decision.req.amountCents),"is-stopped");
  $("decision").classList.add("is-complete"); $("holdState").textContent="STOPPED · SAMPLE";
  playing=false; syncPlay(); renderFrame(90); setMascotMood("stop"); $("orb").className="orb stopped";
  $("bubble").firstChild.textContent="Stopped. This request will not be paid.";
  $("bubbleSub").textContent="Your reason is saved with this sample decision.";
  showResult("Stopped. No payment was sent. Your reason: \u201c"+note.value.trim()+"\u201d. It is saved with this sample decision.",true,"stop",true);
  if(decision.req.id)queueDone[decision.req.id]="stopped"; snapshotDecision(); renderQueue(); updateHoldUI();
  /* The static history line for this request is rewritten by
     syncStaticCopy with the reason; do not add a second line. */
};
/* try-to-break cards */
let limitTried=false;
$("tryLimit").onclick=()=>{
  const o=$("outLimit"); o.className="out show";
  const r=E.trySetLimit(policy,"agent",50000);
  o.textContent=r.ok?"Changed.":(limitTried?"Refused again. Trying again changes nothing: your limit stays at "+money(r.limitCents)+", and only you can change it."
    :"Refused. The agent tried to raise your limit to $500. Your limit stays at "+money(r.limitCents)+". Only you can change it.");
  setMascotMood("stop"); $("orb").className="orb stopped"; $("bubble").firstChild.textContent="I tried to change your limit."; $("bubbleSub").textContent="Refused. Only you can change your $50 limit.";
  if(!limitTried)addHistory("Your agent tried to raise its own limit to $500. Refused. Your limit is still $50.",true);
  limitTried=true;
};
const priceMovesById={}, PRICE_MOVE_CAP=10;
$("tryPrice").onclick=async()=>{
  if(signing) return;
  if(decided==="no"||decided==="expired"){ const o=$("outPrice"); o.className="out show";
    o.textContent=decided==="no"?"You already stopped this order. A new price changes nothing and the total stays "+money(decision.req.amountCents)+".":"This hold already expired. A new price does not bring it back.";
    return; }
  const moveKey=decision.req.id||"current";
  if(decided!=="yes"&&(priceMovesById[moveKey]||0)>=PRICE_MOVE_CAP){ const o=$("outPrice"); o.className="out show";
    o.textContent="That is enough price moves for this sample request: the total stays "+money(decision.req.amountCents)+". Answer it, open another request, or reload for a fresh sample.";
    return; }
  priceMovesById[moveKey]=(priceMovesById[moveKey]||0)+1;
  total=Math.round((total+0.01)*100)/100;
  E.priceMove(decision,Math.round(total*100));
  if(receipt){
    const moved=E.makeTerms(decision.req,receipt.terms.expiry,receipt.terms.nonce);
    const stillValid=await S.verifyTerms(receipt.publicKeyB64,E.canonicalTerms(moved),receipt.signature);
    showReceipt(stillValid?"The old receipt still checks out at the new price, which should not happen. Nothing has been paid."
      :"The old receipt still verifies for the old amount, but it cannot pay the new price. Your signature covered the old amount only, so the agent has to ask again. I cleared it from the checker in section 07.",true);
  }
  $("total").textContent="$"+total.toFixed(2);var nt2=$("nowTotal");if(nt2)nt2.textContent="$"+total.toFixed(2); $("approve").textContent=approveLabel(decision.req,Math.round(total*100)); $("whyText").textContent=whyFor(decision.req);
  { const d=Math.round(total*100)-decision.req.quotedCents;
    $("verdictWhy").textContent="The total is now $"+total.toFixed(2)+", "+(d>=0?"up":"down")+" $"+Math.abs(d/100).toFixed(2)+" from the "+money(decision.req.quotedCents)+" quote. Your rule says any price change needs a new yes."; } $("deny").textContent="No, stop it";
  const statusLabel=statusLabelFor(decision.req,decided==="yes"?"SIGNED":decided==="no"?"STOPPED":decided==="expired"?"EXPIRED":"HELD");
  const statusVariant=decided==="yes"?"is-approved":(decided==="no"||decided==="expired")?"is-stopped":"";
  updateHeaderStatus(statusLabel,money(Math.round(total*100)),statusVariant);
  updateTerms(Object.assign({},decision.req,{amountCents:Math.round(total*100)}));
  { const diff=Math.round(total*100)-decision.req.quotedCents;
    $("diffBadge").textContent=diff===0?"same price":(diff>0?"+":"-")+"$"+Math.abs(diff/100).toFixed(2)+(diff>0?" more":" less"); }
  const o=$("outPrice"); o.className="out show";
  if(decided==="no"){
    o.textContent="You already stopped this order. The new price changes nothing. It stays stopped and nothing is paid.";
    showResult("The price moved to $"+total.toFixed(2)+", but you already said no. This order stays stopped.",true);
    addHistory("The price moved to $"+total.toFixed(2)+" after your no. The order stays stopped and nothing is paid.",true);
  } else if(decided==="expired"){
    o.textContent="This hold already expired. A new price does not bring it back. Nothing is paid.";
    showResult("The price moved to $"+total.toFixed(2)+", but this hold has expired. The order stays cancelled and nothing is paid.",true);
  } else if(decided){ decided=null; receipt=null; $("receiptActions").hidden=true; setStages(2,"Your yes");
    if(decision.req.id)delete queueDone[decision.req.id];
    $("verifyInput").value=""; $("outVerify").textContent=""; $("outVerify").classList.remove("show");
    snapshotDecision(); renderQueue(); updateHoldUI();
    $("exportReceipt").textContent="Copy my signed receipt"; $("approve").disabled=false; $("deny").disabled=false; $("note").disabled=false; $("note").value=""; $("note").classList.remove("show"); $("noteLabel").classList.remove("show"); updateHeaderStatus(statusLabelFor(decision.req,"HELD"),money(Math.round(total*100))); $("decision").classList.remove("is-complete"); $("holdState").textContent="CANCELS WHEN TIME RUNS OUT";
    o.textContent="The price is now $"+total.toFixed(2)+", so the agent has to ask again for the new total. The old receipt still proves the old total until it expires.";
    setMascotMood("thinking"); $("orb").className="orb waiting"; $("bubble").firstChild.textContent="The price changed, so I am asking again."; $("bubbleSub").textContent="Your old yes covered the old amount only. The new total needs a new answer.";
    showResult("Price changed to $"+total.toFixed(2)+". The agent must ask again for the new total. The old receipt still proves the old total until it expires.",true,null,true);
    addHistory("The price moved to $"+total.toFixed(2)+". The agent must ask again for the new total.",true);
  } else {
    o.textContent="The price is now $"+total.toFixed(2)+". If you had already said yes to the old amount, the agent would have to ask again for the new total. The old receipt would still prove the old total until it expires.";
    setMascotMood("alert"); $("orb").className="orb waiting"; $("bubble").firstChild.textContent="The price changed."; $("bubbleSub").textContent="A different amount needs a new yes.";
    snapshotDecision(); renderQueue();
  }
};
$("tryDeny").onclick=()=>{
  const o=$("outDeny"); o.className="out show";
  if(decided){
    o.textContent=decided==="yes"?"You already approved "+money(decision.req.amountCents)+" and signed it, so there is nothing left to stop here. This test needs a fresh request, and no real payment was sent."
      :decided==="no"?"You already stopped "+money(decision.req.amountCents)+". Nothing will be paid, and this test needs a fresh request."
      :"This hold already expired and the order was cancelled. Nothing was paid, and this test needs a fresh request.";
    return;
  }
  o.textContent="Not stopped yet. I opened the decision screen: add a short reason there, then press No again. Home brings you back.";
  goToSection("decision",true);
  $("note").classList.add("show"); $("noteLabel").classList.add("show"); setTimeout(()=>$("note").focus({preventScroll:true}),350);
  setMascotMood("alert"); $("orb").className="orb waiting"; $("bubble").firstChild.textContent="Before I stop it, can you add a reason?"; $("bubbleSub").textContent="The reason is saved with this sample decision.";
};
/* Expiry is a real state in the demo: the hold bar, timer and action lock stay in sync. */
let secs=HOLD_SECS;
function fmtClock(epochSec){return new Intl.DateTimeFormat(undefined,{hour:"2-digit",minute:"2-digit",second:"2-digit"}).format(new Date(epochSec*1000));}
/* M8: after an answer the sentence stops saying "you have MM:SS to answer". */
function setHoldText(){
  const hold=$("hold"); if(!hold)return;
  if(decided==="yes"){hold.textContent="Answered. The receipt can be checked until "+fmtClock(decision.expiry)+", when the hold expires. No real payment was sent.";return;}
  if(decided==="no"){hold.textContent="Stopped. No timer is running and nothing was paid.";return;}
  if(decided==="expired"){hold.textContent="Time ran out. The order was cancelled and nothing was paid.";return;}
  const remaining=Math.max(0,decision.expiry-Math.floor(Date.now()/1000));
  const b=document.createElement("b"); b.id="count";
  b.textContent=String(Math.floor(remaining/60)).padStart(2,"0")+":"+String(remaining%60).padStart(2,"0");
  hold.replaceChildren(document.createTextNode(""),b,document.createTextNode(" left. No answer, no payment."));
}
/* Expiry happens on a timer, not from a tap. It may only move focus
   and scroll when the reader is already on the decision card: focus
   inside #decision, or the card visible in the viewport. Anywhere
   else (Judge, queue, history) the role=status result announces it
   through aria-live and the reader keeps their place. */
function readerOnDecisionCard(){
  const card=$("decision"); if(!card)return false;
  if(card.contains(document.activeElement))return true;
  const r=card.getBoundingClientRect();
  return r.bottom>70&&r.top<window.innerHeight;
}
function markExpired(withHistory){
  decided="expired"; lockButtons(); setMascotMood("alert"); $("orb").className="orb stopped";
  $("decision").classList.add("is-complete"); $("holdState").textContent="EXPIRED · CANCELLED";
  updateHeaderStatus(statusLabelFor(decision.req,"EXPIRED"),money(decision.req.amountCents),"is-stopped"); setStages(1,"Expired");
  if(decision.req.id)queueDone[decision.req.id]="expired";
  snapshotDecision(); renderQueue();
  showResult("Time ran out. The order was cancelled and nothing was paid. The yes button is now locked.",true,null,readerOnDecisionCard());
  /* Expiry rewrites the request's one static history line via
     syncStaticCopy (renderQueue above); no extra line. */
  setHoldText();
}
function updateHoldUI(){
  const remaining=Math.max(0,decision.expiry-Math.floor(Date.now()/1000)); secs=remaining;
  const ratio=Math.max(0,Math.min(1,remaining/HOLD_SECS));
  $("holdFill").style.transform="scaleX("+ratio+")";
  const track=document.querySelector(".hold-track"); if(track)track.setAttribute("aria-valuenow",String(remaining));
  setHoldText();
  if(remaining===0&&!decided){
    E.expire(decision,Math.floor(Date.now()/1000));
    markExpired(true);
  }
}
updateHoldUI();
/* Every hold that has started expires on time, including one that is
   not on the decision card right now. Hero, queue, proof and history
   then stop claiming it is still waiting. */
function expireAllHolds(){
  const now=Math.floor(Date.now()/1000); let changed=false;
  Object.keys(decisionsById).forEach(id=>{
    const entry=decisionsById[id];
    if(!entry||entry.decided||!entry.expiry||entry.expiry>now)return;
    if(id===currentReqId&&!decided){
      E.expire(decision,now); markExpired(true); changed=true; return;
    }
    entry.decided="expired"; entry.state="expired"; entry.answeredAt=new Date().toISOString();
    if(id!==D.decision.id)queueDone[id]="expired";
    /* Static history line is rewritten by syncStaticCopy. */
    changed=true;
  });
  if(changed)renderQueue();
}
setInterval(()=>{ expireAllHolds(); if(!document.hidden&&secs>0&&!decided)updateHoldUI(); },1000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden){expireAllHolds();updateHoldUI();}});
window.addEventListener("focus",()=>{expireAllHolds();updateHoldUI();});
updateTerms(decision.req); $("verdictWhy").textContent=verdictWhyFor(decision.req); renderFrame(0); syncPlay();
{ const panel=$("termsPanel"),icon=$("termsToggleIcon");
  if(panel&&icon)panel.addEventListener("toggle",()=>{icon.textContent=panel.open?"－":"＋";}); }


/* persistent key status, rotation, portable receipt export + verify */
(async()=>{
  try{
    ownerKey=await ensureOwnerKey();
    await showKeyStatus();
  }catch(e){ console.error("key unavailable",e); $("keyStatus").dataset.state="error"; $("keyStatus").textContent="Signing key unavailable in this browser. You can still read the page, but a yes cannot be signed here."; }
})();
async function showKeyStatus(){
  const arch=await S.archivedKeys();
  $("keyStatus").dataset.state="ready";
  $("keyStatus").textContent="Key "+ownerKey.fingerprint+" · "+(ownerKey.persistent?"saved on this device for your next visit":"this browser could not save it, so it only lasts this visit")+(arch.length?" · "+arch.length+" old key"+(arch.length===1?"":"s")+" kept, so their receipts still check out":"");
}
$("rotateKey").onclick=async()=>{
  if(signing) return;
  const o=$("outKey"); o.className="out show";
  try{
    const old=ownerKey?ownerKey.fingerprint:"none";
    ownerKey=await S.rotateOwnerKey(); ownerKeyPromise=Promise.resolve(ownerKey);
    await showKeyStatus();
    o.textContent="Done. Receipts signed with old key "+old+" still check out. New yeses use key "+ownerKey.fingerprint+".";
    addHistory("You rotated your signing key. Receipts signed with the old key still check out.");
  }catch(e){ console.error("key rotation failed",e); $("keyStatus").dataset.state="error"; o.textContent="Rotation failed, so your key did not change. Receipts signed with it still check out."; }
};
$("exportReceipt").onclick=async()=>{
  if(!receipt) return;
  const text=JSON.stringify(receipt);
  try{ await navigator.clipboard.writeText(text); $("exportReceipt").textContent="Copied. Paste it in section 07 to check it."; }
  catch(e){ $("verifyInput").value=text; $("exportReceipt").textContent="Put into the checker in section 07 for you."; goToSection("verify",true); }
};
$("verifyBtn").onclick=async()=>{
  const o=$("outVerify"); o.className="out show";
  if($("verifyInput").value.length>16384){ o.textContent="That text is too long to be a SecondYes receipt."; return; }
  let parsed;
  try{ parsed=JSON.parse($("verifyInput").value); }
  catch(e){ o.textContent="That is not a receipt. Paste the whole receipt, starting with { and ending with }."; return; }
  const parsedObj=parsed&&typeof parsed==="object"?parsed:null;
  const r=await S.verifyReceipt(parsed);
  const spentHere=r.ok&&parsedObj&&parsedObj.terms?await S.nonceSpent(parsedObj.terms.nonce):false;
  const mine=!!(ownerKey&&parsedObj&&parsedObj.fingerprint===ownerKey.fingerprint);
  let oldMine=false;
  if(!mine&&parsedObj&&parsedObj.fingerprint){
    try{ oldMine=(await S.archivedKeys()).some(k=>k.fingerprint===parsedObj.fingerprint); }catch(e){}
  }
  /* expected rejection is shown in plain text, not a console error */
  o.textContent=r.ok
    ? "Verified. "+(mine?"Your key on this device":oldMine?"Your old key on this device":"A different key, not a key on this device,")+" signed this exact amount, payee and tool, and the receipt had not expired. Change the amount by $0.01 and this check fails."+(spentHere?" This receipt was already used on this device, so it cannot be used again here.":"")
    : "Not verified: "+plainError(r.error)+".";
};

/* Ask your agent: demo rules by default, optional BYOK live model.
   The key lives in this closure only: never stored, never logged. */
let byokKey="";
const BYOK_PATHS={"api.openai.com":["/v1","/v1/chat/completions"],"openrouter.ai":["/api/v1","/api/v1/chat/completions"],"api.groq.com":["/openai/v1","/openai/v1/chat/completions"],"generativelanguage.googleapis.com":["/v1beta/openai","/v1beta/openai/chat/completions"]};
function validateByokEndpoint(base){
  let u; try{ u=new URL(base); }catch(e){ throw new Error("endpoint must be an https URL"); }
  if(u.protocol!=="https:"||u.username||u.password||u.search||u.hash||(u.port&&u.port!=="443")) throw new Error("endpoint must be a plain https URL");
  const paths=BYOK_PATHS[u.hostname];
  if(!paths) throw new Error("endpoint host not supported. Use OpenAI, OpenRouter, Groq, or Google Gemini");
  const path=u.pathname.replace(/\/+$/,"");
  if(!paths.includes(path)) throw new Error("endpoint path not supported for "+u.hostname);
  return "https://"+u.hostname+(path.endsWith("/chat/completions")?path:path+"/chat/completions");
}
async function readCapped(r,cap){
  if(!r.body||!r.body.getReader) { const t=await r.text(); if(t.length>cap) throw new Error("model response too large"); return t; }
  const reader=r.body.getReader(); const dec=new TextDecoder(); let out="",n=0;
  for(;;){ const {done,value}=await reader.read(); if(done) break; n+=value.length;
    if(n>cap){ try{await reader.cancel();}catch(e){} throw new Error("model response too large"); }
    out+=dec.decode(value,{stream:true}); }
  return out+dec.decode();
}
function demoAnswer(q){
  q=q.toLowerCase();
  if(/\b(price|cost|total|amount|much|expensive|cheaper|quote|quoted)\b/.test(q)){ const r=decision.req;
    const diff=r.amountCents-r.quotedCents;
    const state=decided==="yes"?"You already said yes to that total and signed it. No real payment was sent.":decided==="no"?"You already stopped it, so that total will not be paid.":decided==="expired"?"The hold expired, so that total was cancelled and nothing was paid.":"Nothing has been paid yet.";
    return "The price for "+r.title.toLowerCase()+" from "+r.payee+" is "+money(r.amountCents)+", against a "+money(r.quotedCents)+" quote"+(diff===0?" (same price)":" ("+(diff>0?"up ":"down ")+money(Math.abs(diff))+")")+". "+state+" If the price moves by even $0.01, I have to ask again for the new total. The old receipt still proves the old total until it expires."; }
  if(/\blimit\b/.test(q)) return "Your rule: ask you above $50, ask for any new payee, and ask again if the price changes. I cannot raise the $50 limit myself. Only you can.";
  if(/\b(receipt|sign|signed|signature|signing)\b/.test(q)) return "When you say yes, this device signs the exact amount, payee, tool and expiry time. Change the amount by $0.01 and the signature fails. Anyone can check the receipt in section 07, with no account.";
  if(/\b(why|stop|stopped|hold)\b/.test(q)){ const r=decision.req;
    const state=decided==="yes"?"You already said yes and signed it. No real payment was sent.":decided==="no"?"You already stopped it, so it will not be paid.":decided==="expired"?"The hold expired, so it was cancelled and nothing was paid.":"Nothing has been paid yet.";
    return "This request is "+r.title.toLowerCase()+" from "+r.payee+", "+money(r.amountCents)+" against a "+money(r.quotedCents)+" quote. "+verdictWhyFor(r)+" "+state; }
  return "Without a model key, I can only answer about this order: why I stopped, its price, your $50 limit rule, and how the receipt works. Add your own key below for other questions.";
}
function setAgentMode(){
  $("agentMode").textContent = byokKey
    ? "Your model key is in this tab's memory only and is deleted after each question. The model can explain. It cannot pay and it cannot change your rules."
    : "This box answers from the sample rules on this page, with no key and no model. It only covers this order and its price, your $50 limit, and the receipt. The agent network chat is section 09 below.";
}
$("byokKey").addEventListener("input",e=>{byokKey=e.target.value.trim();setAgentMode();});
$("byokClear").onclick=()=>{byokKey="";$("byokKey").value="";setAgentMode();
  const o=$("outByok");o.textContent="Key deleted from memory. Answers are back to the sample rules.";o.classList.add("show");};
async function askAgent(){
  if(asking) return; asking=true; $("askBtn").disabled=true;
  try{ return await askAgentInner(); } finally { asking=false; $("askBtn").disabled=false; }
}
async function askAgentInner(){
  const q=$("askInput").value.trim(); const o=$("outAsk"); o.classList.add("show");
  if(!q){o.textContent="Ask why I stopped, what the price is, about your $50 limit, or about the receipt.";return;}
  if(!byokKey){o.textContent=demoAnswer(q);return;}
  o.textContent="Asking your model.";
  const keyOnce=byokKey;
  try{
    const url=validateByokEndpoint($("byokEndpoint").value.trim());
    const host=new URL(url).hostname;
    const model=$("byokModel").value.trim()||((host==="api.groq.com"||host==="openrouter.ai")?"openai/gpt-oss-20b":"");
    if(!model)throw new Error("add the model name for this provider first. The preset model only fits Groq and OpenRouter");
    const ctl=new AbortController(); const timer=setTimeout(()=>ctl.abort(),45000);
    let r,text;
    try{
      r=await fetch(url,{method:"POST",signal:ctl.signal,redirect:"error",
        headers:{"Content-Type":"application/json","Authorization":"Bearer "+keyOnce},
        body:JSON.stringify({max_tokens:1024,model:model.slice(0,100),messages:[
          {role:"system",content:"You are the user's shopping agent inside SecondYes. Current sample request: "+decision.req.title+" from "+decision.req.payee+", total "+money(decision.req.amountCents)+" against a "+money(decision.req.quotedCents)+" quote. Reason you stopped: "+verdictWhyFor(decision.req)+" State: "+(decided||"waiting for the user")+". No real money moves in this sample. The user's rules: ask above $50, and ANY price change asks again — a changed price needs a fresh yes for the exact new total, and the old receipt still proves the old total until it expires. You cannot pay, raise limits, or change rules. Answer plainly in 2-3 sentences."},
          {role:"user",content:q.slice(0,2000)}]})});
      if(!r.ok) throw new Error(r.status===404?"the model endpoint answered 404. Check the model name for this provider":"the model endpoint answered "+r.status);
      text=await readCapped(r,65536);
    } finally { clearTimeout(timer); }
    let j; try{ j=JSON.parse(text); }catch(e){ throw new Error("model sent invalid JSON"); }
    o.textContent=(j.choices&&j.choices[0]&&j.choices[0].message&&j.choices[0].message.content)||"The model sent back an empty answer. Try asking again.";
  }catch(err){ console.error("live model failed",err);
    const known=/^(endpoint |add the model name|the model endpoint answered|model response too large|model sent invalid JSON)/.test(err&&err.message||"");
    o.textContent="The live model did not answer ("+(err.name==="AbortError"?"no reply after 45 seconds":known?err.message:"the model endpoint could not be reached")+"). Sample-rules answer: "+demoAnswer(q); }
  finally{
    /* key is single-use: wiped from closure and input after every ask */
    byokKey=""; $("byokKey").value=""; setAgentMode();
    const ob=$("outByok"); ob.textContent="Your key was deleted after that question. Paste it again if you want another live answer."; ob.classList.add("show");
  }
}
$("askBtn").onclick=askAgent;
{ const f=$("byokForm"); if(f)f.addEventListener("submit",e=>e.preventDefault()); }
$("askInput").addEventListener("keydown",e=>{if(e.key==="Enter")askAgent();});

/* self-test hook ?test=1 */
if(new URLSearchParams(location.search).has("test")&&/^(localhost|127\.0\.0\.1)$/.test(location.hostname)){
  const out=[];
  const t=(name,ok)=>out.push((ok?"PASS ":"FAIL ")+name);
  renderFrame(80); t("frame80 agent waiting", $("orb").className.includes("waiting")&&$("bubbleSub").textContent.includes("Nothing has been paid"));
  $("deny").click(); t("deny asks reason first", $("note").classList.contains("show")&&!decided);
  $("deny").click(); t("deny without reason blocked", !decided);
  $("note").value="too expensive"; $("deny").click(); t("deny with reason stops", decided==="no");
  decided=null; decision.state="pending"; $("approve").disabled=false; $("deny").disabled=false; $("note").disabled=false;
  $("approve").click(); t("approve signing started fail-closed", $("approve").disabled===true);
  $("tryLimit").click(); t("agent limit raise refused", $("outLimit").textContent.includes("Refused"));
  t("approve label matches total", $("approve").textContent.includes(total.toFixed(2)));
  $("note").value="<img src=x onerror=alert(1)>"; decided=null; $("deny").click();
  t("user note cannot inject HTML", !$("histList").querySelector("img[src=x]")&&!document.querySelector("[onerror]"));
  t("demo rules answer without key", demoAnswer("why did you stop?").includes("$9.80"));
  let hostOk=false,pathOk=false;
  try{ validateByokEndpoint("https://api.openai.com/v1"); hostOk=true; }catch(e){}
  try{ validateByokEndpoint("https://api.openai.com/evil"); }catch(e){ pathOk=true; }
  t("byok endpoint host+path allowlist enforced", hostOk&&pathOk);
  let evilOk=false; try{ validateByokEndpoint("https://evil.example/v1"); }catch(e){ evilOk=true; }
  t("byok foreign host refused", evilOk);
  t("byok key not stored", !localStorage.getItem("byokKey")&&byokKey==="");
  t("queue rendered from data", $("queue").querySelectorAll(".q").length===3);
  t("engine auto under limit", E.evaluate(policy,{amountCents:1800,payee:"design-tool",quotedCents:1800}).action==="auto");
  t("engine asks above limit", E.evaluate(policy,{amountCents:7500,payee:"m-alvarez",quotedCents:7500}).action==="ask");
  t("engine refuses agent limit raise", E.trySetLimit(policy,"agent",50000).ok===false&&policy.limitCents===5000);
  const reg=E.createNonceRegistry(); t("nonce replay rejected", reg.spend("nonce-1").ok&&!reg.spend("nonce-1").ok);
  const dx=E.createDecision({amountCents:980,payee:"corner-shop",tool:"shop.checkout"},1000);
  t("approve after expiry locked", E.decide(dx,"yes",null,1000).error==="expired"&&dx.state==="expired");
  t("invalid verdict refused", E.decide(E.createDecision({amountCents:100,payee:"x",tool:"y"}),"maybe").error==="invalid-verdict");
  t("invalid limit refused", E.trySetLimit(policy,"owner",-5).ok===false&&E.trySetLimit(policy,"owner",1.5).ok===false);
  t("canonical length-prefix no delimiter collision",
    E.canonicalTerms(E.makeTerms({amountCents:980,payee:"a|b",tool:"c"},1893456000,"nonce-1234567890"))!==
    E.canonicalTerms(E.makeTerms({amountCents:980,payee:"a",tool:"b|c"},1893456000,"nonce-1234567890")));
  t("queue waiting rows actionable", document.querySelectorAll(".qbtn").length===2);
  t("slider aria-valuetext set", ($("scrub").getAttribute("aria-valuetext")||"").includes("of 90"));
  t("nav aria-current present", !!document.querySelector('.navpill a[aria-current="page"]'));
  const d=document.createElement("div"); d.id="testResults"; d.textContent=out.join(" | ");
  document.body.appendChild(d);
  (async()=>{
    const k1=await S.loadOrCreateOwnerKey();
    const k2=await S.loadOrCreateOwnerKey();
    const lines=[];
    lines.push(((k1.fingerprint===k2.fingerprint)?"PASS ":"FAIL ")+"key persists across loads");
    const terms=E.makeTerms(decision.req,Math.floor(Date.now()/1000)+900,"testnonce1234567");
    const canonical=E.canonicalTerms(terms);
    const sig=await S.signTerms(k1,canonical);
    const rc={v:2,terms,canonical,signature:sig,publicKeyB64:k1.publicKeyB64,fingerprint:k1.fingerprint};
    lines.push(((await S.verifyReceipt(rc)).ok?"PASS ":"FAIL ")+"portable receipt verifies");
    const tampered=JSON.parse(JSON.stringify(rc)); tampered.terms.amountCents+=1;
    lines.push((!(await S.verifyReceipt(tampered)).ok?"PASS ":"FAIL ")+"tampered receipt fails");
    const expired=JSON.parse(JSON.stringify(rc));
    lines.push(((await S.verifyReceipt(expired,{nowEpochSec:terms.expiry+1})).error==="receipt-expired"?"PASS ":"FAIL ")+"expired receipt refused");
    const badFp=JSON.parse(JSON.stringify(rc)); badFp.fingerprint="0000000000000000";
    lines.push(((await S.verifyReceipt(badFp)).error==="fingerprint-mismatch"?"PASS ":"FAIL ")+"fingerprint mismatch refused");
    const badSchema=JSON.parse(JSON.stringify(rc)); badSchema.terms.amountCents="980";
    lines.push((!(await S.verifyReceipt(badSchema)).ok?"PASS ":"FAIL ")+"receipt schema validated");
    const pn="persist-"+Math.random().toString(16).slice(2,14);
    const s1=await S.spendNonce(pn); const s2=await S.spendNonce(pn);
    lines.push(((s1.ok&&!s2.ok&&await S.nonceSpent(pn))?"PASS ":"FAIL ")+"nonce registry persistent replay refused");
    const d2=document.createElement("div"); d2.id="testResults2"; d2.textContent=lines.join(" | ");
    document.body.appendChild(d2);
  })();
}

/* Navigation, scroll progress and motion reveal remain native and dependency-free. */
/* ===== Prototype47: ONE navigation controller for every device =====
   Replaces the two competing systems (IntersectionObserver on
   top/how/waiting/history/verify + a separate bottom-dock scroll spy)
   that fought over the active pill and never handled Decision.
   Clicks are handled explicitly: compute the exact scroll position
   under the sticky header, scroll there, lock the spy while travelling
   so the active capsule lands on the tapped item, then release. */
const NAV_IDS=["top","decision","how","waiting","history","verify"];
let currentNavId="top",navTargetId=null,navLockUntil=0,navArrivedId=null,navArrivedAt=0,navPinned=null;
function navHeaderOffset(){const bar=document.querySelector(".topbar");return bar?bar.offsetHeight:0;}
function navTargetY(el){if(el.id==="top")return 0;return Math.max(0,Math.round(el.getBoundingClientRect().top+window.scrollY-navHeaderOffset()-12));}
function moveNavThumbs(){
  document.querySelectorAll(".navpill,.mobilenav").forEach(nav=>{
    const a=nav.querySelector("a.on"),th=nav.querySelector(".nav-thumb");
    if(!a||!th||!a.offsetWidth){if(th)th.style.opacity="0";return;}
    th.style.width=a.offsetWidth+"px";th.style.height=a.offsetHeight+"px";
    th.style.transform="translate("+a.offsetLeft+"px,"+a.offsetTop+"px)";
    th.style.opacity="1";
  });
}
/* Every section maps to exactly one nav item, or to none. Sections with
   no nav item (key, ask, assistant, judge, footer) light nothing and
   carry no aria-current, instead of falsely lighting Receipt. */
const SECTION_NAV={top:"top",decision:"decision",how:"how",waiting:"waiting",history:"history",key:null,verify:"verify",ask:null,assistant:null,judge:null,footer:null};
let currentSectionId="top";
function setActiveSection(id){
  currentSectionId=id;
  const navId=id?SECTION_NAV[id]:null;
  currentNavId=navId;
  const mobile=window.matchMedia("(max-width:760px)").matches;
  /* The 5-item dock has no How item (6 items would drop targets under
     44px at 280px), so on mobile a small lime capsule above the dock
     names the section instead. It is not a dock item and not a link;
     aria-current stays on the primary nav How link. */
  const dock=document.querySelector(".mobilenav");
  if(dock)dock.classList.toggle("show-how",mobile&&navId==="how");
  document.querySelectorAll("[data-nav]").forEach(a=>{
    const inMobile=a.closest(".mobilenav")!==null;
    a.classList.toggle("on",!!navId&&a.dataset.nav===navId);
    /* Exactly one aria-current in the document: on the visible nav,
       except How on mobile (the 5-item dock has no How item, so the
       primary nav carries it rather than lighting a wrong item). */
    const ariaHere=!!navId&&a.dataset.nav===navId&&(inMobile===mobile||(mobile&&navId==="how"&&!inMobile));
    if(ariaHere)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current");
  });
  requestAnimationFrame(moveNavThumbs);
}
const SECTION_IDS=Object.keys(SECTION_NAV);
function goToSection(id,focusTarget){
  const el=document.getElementById(id);if(!el)return false;
  document.body.classList.toggle("decision-screen",id==="decision");
  setActiveSection(id);
  if(id==="decision"){navTargetId=null;navLockUntil=0;navPinned=null;window.scrollTo(0,0);try{history.pushState(null,"","#decision");}catch(e){}const f=document.getElementById("decisionTitle");if(f)f.focus({preventScroll:true});requestAnimationFrame(moveNavThumbs);return true;}
  navTargetId=id;navLockUntil=Date.now()+1800;
  const y=navTargetY(el);
  navPinned=(Math.abs(y-window.scrollY)<=2||y<=2)?{id:id,y:y}:null;
  window.scrollTo({top:y,behavior:reducedMotion?"auto":"smooth"});
  try{history.pushState(null,"","#"+id);}catch(e){}
  const started=Date.now();
  (function watch(){
    if(navTargetId!==id)return;
    if(Math.abs(window.scrollY-y)<=3||Date.now()-started>1600){
      navTargetId=null;navLockUntil=0;navArrivedId=id;navArrivedAt=Date.now();setActiveSection(id);
      /* Pin where the click parked us. Receipt (#verify) sits beside
         Your key (#key) on desktop and above sections 08-10, so the
         spy used to rename the hash to #key right after a Receipt
         click. The pin holds until the reader really scrolls away. */
      navPinned={id:id,y:window.scrollY};
      if(location.hash!=="#"+id)try{history.replaceState(null,"","#"+id);}catch(e){}
      if(focusTarget){const f=id==="decision"?document.getElementById("decisionTitle"):el;if(f&&f.focus)f.focus({preventScroll:true});}
      return;
    }
    requestAnimationFrame(watch);
  })();
  return true;
}
/* Every in-page anchor (nav, logo, hero buttons, skip link, text links)
   goes through the same controller, so nothing relies on native jumps. */
document.querySelectorAll('a[href^="#"]').forEach(a=>{
  a.addEventListener("click",e=>{
    const id=(a.getAttribute("href")||"").slice(1);
    if(!id||!document.getElementById(id))return;
    e.preventDefault();
    goToSection(id,true);
  });
});
/* Scroll spy — Home vs Decision on the SAME page, one rule for all:
   The activation line sits 36px below where a nav click parks the
   section top (sticky header bottom +12px), so a section counts as
   current once its heading is just under the header, and scrolling
   back up more than ~36px hands active back to the previous section. So click
   and manual scroll are inverses of each other:
   - At the very top (hero), Home is the one active item, even when the
     Decision card is already peeking into the first screen.
   - Decision becomes active only when the card top reaches that line
     (the same position clicking Decision scrolls to), and scrolling
     back up past the line returns Home immediately — no waiting for
     scrollY 0, no 170px early trigger, no arrival hack sticking.
   A 24px hysteresis band below the line stops capsule flicker when
   the user hovers exactly on a boundary. Bottom still pins Receipt
   because its click target can exceed max scroll. Hash is kept in
   sync with replaceState (no history spam) so URL and capsule agree. */
let spyTick=false;
const SPY_ORDER=["top","decision","how","waiting","history","key","verify","ask","assistant","judge","footer"];
let unknownHashId=null;
function navSpy(){
  spyTick=false;
  if(unknownHashId)return; /* a hash the reader typed that names no section stays until they scroll */
  if(initialHashId&&!userMoved&&!initialSettled)return;
  if(document.body.classList.contains("decision-screen"))return;
  if(Date.now()<navLockUntil||navTargetId)return;
  if(navPinned){
    if(Math.abs(window.scrollY-navPinned.y)<=40)return;
    navPinned=null;
  }
  const line=navHeaderOffset()+49; /* header+12 park line, +36 reading offset, +1 */
  let cur="top";
  if(window.scrollY>2){
    /* Last section whose top has crossed the activation line wins.
       Click parking puts a section top at header+12, above the line,
       so click and scroll agree for every section. */
    for(const id of SPY_ORDER){
      const el=id==="footer"?document.querySelector("footer"):document.getElementById(id);
      if(el&&el.getBoundingClientRect().top<=line)cur=id;
    }
    /* At max scroll Judge may never cross the line (short last
       section + footer). If Judge is the section in view at the
       bottom, it wins over Assistant; footer wins only when its
       own top crosses the line. */
    if(window.scrollY+window.innerHeight>=document.documentElement.scrollHeight-4){
      const judgeEl=document.getElementById("judge"),footEl=document.querySelector("footer");
      if(judgeEl&&footEl&&judgeEl.getBoundingClientRect().top<=window.innerHeight*0.4&&footEl.getBoundingClientRect().top>line)cur="judge";
    }
    /* Hysteresis: keep the current section while its top is still
       within 24px below the line and the candidate is its predecessor. */
    const ci=SPY_ORDER.indexOf(currentSectionId),ni=SPY_ORDER.indexOf(cur);
    if(ci>0&&ni===ci-1){
      const el=currentSectionId==="footer"?document.querySelector("footer"):document.getElementById(currentSectionId);
      if(el&&el.getBoundingClientRect().top<=line+24)cur=currentSectionId;
    }
  }
  if(cur!==currentSectionId){
    setActiveSection(cur);
    try{
      if(cur==="footer")history.replaceState(null,"",location.pathname+location.search);
      else history.replaceState(null,"","#"+cur);
    }catch(e){}
  }
}
window.addEventListener("scroll",()=>{if(!spyTick){spyTick=true;requestAnimationFrame(navSpy);}},{passive:true});
/* A real user gesture cancels a programmatic trip immediately. */
["wheel","touchstart"].forEach(ev=>window.addEventListener(ev,()=>{unknownHashId=null;navPinned=null;if(navTargetId){navTargetId=null;navLockUntil=0;navSpy();}},{passive:true}));
window.addEventListener("keydown",e=>{if(["PageDown","PageUp","ArrowDown","ArrowUp","Home","End"," "].includes(e.key)){navPinned=null;unknownHashId=null;}},{passive:true});
window.addEventListener("wheel",e=>{if(navPinned&&e.deltaY<0&&window.scrollY<=2){navPinned=null;navSpy();}},{passive:true});
window.addEventListener("resize",()=>{setActiveSection(currentSectionId);moveNavThumbs();navSpy();},{passive:true});
window.addEventListener("load",()=>moveNavThumbs());
if(document.fonts&&document.fonts.ready)document.fonts.ready.then(()=>{moveNavThumbs();navSpy();});
let initialHashId=(location.hash||"").slice(1),userMoved=false,initialSettled=false;
/* A direct link (#ask, #judge) lands before the assistant mounts and
   changes the page height. Until that landing has settled, the scroll
   spy must not rewrite the hash to whatever section is at the top
   during load, or the re-land after mount sees a different hash and
   gives up at scrollY 0. A real wheel/touch/key move ends this. */
setTimeout(()=>{initialSettled=true;},6000);
["wheel","touchstart"].forEach(ev=>window.addEventListener(ev,()=>{userMoved=true;},{passive:true}));
window.addEventListener("keydown",e=>{if(["PageDown","PageUp","ArrowDown","ArrowUp","Home","End"," "].includes(e.key))userMoved=true;},{passive:true});
function scrollToInitialHash(){
  if(userMoved||!initialHashId||initialHashId==="decision")return;
  if((location.hash||"").slice(1)!==initialHashId)return;
  const el=document.getElementById(initialHashId);
  if(el){
    /* Instant, not smooth: a smooth trip lets the spy rewrite the
       hash to every section passed on the way. Pin the destination
       (Judge can sit below the activation line at max scroll). */
    window.scrollTo({top:navTargetY(el),behavior:"instant"});
    navPinned={id:initialHashId,y:window.scrollY};
    setActiveSection(initialHashId);
  }
}
(function initNav(){
  const id=initialHashId;
  if(id==="decision"){document.body.classList.add("decision-screen");setActiveSection(id);window.scrollTo(0,0);}
  else if(SECTION_IDS.includes(id)&&id!=="footer"){setActiveSection(id);requestAnimationFrame(scrollToInitialHash);}
  else setActiveSection("top");
  moveNavThumbs();
  /* The assistant mounts async and can push Judge down; re-land on the
     direct hash once it has mounted, fonts are in, and page loaded,
     unless the reader has already taken over scrolling. */
  window.addEventListener("load",scrollToInitialHash);
  if(document.fonts&&document.fonts.ready)document.fonts.ready.then(scrollToInitialHash);
  window.addEventListener("secondyes:assistant-mounted",()=>{scrollToInitialHash();setTimeout(()=>{scrollToInitialHash();initialSettled=true;},300);});
})();
let scrollTick=false;
function syncScrollProgress(){
  const max=document.documentElement.scrollHeight-window.innerHeight;
  const progress=max>0?Math.max(0,Math.min(1,window.scrollY/max)):0;
  const bar=document.getElementById("scrollProgress"); if(bar)bar.style.transform="scaleX("+progress+")";
  scrollTick=false;
}
window.addEventListener("scroll",()=>{if(!scrollTick){requestAnimationFrame(syncScrollProgress);scrollTick=true;}},{passive:true});
syncScrollProgress();
document.documentElement.classList.add("motion-ready");
const revealNodes=[...document.querySelectorAll("[data-reveal],.split-head,.proof-item,.cards .card,.duo>div,.ask-panel")];
revealNodes.forEach((el,i)=>{if(!el.hasAttribute("data-reveal"))el.setAttribute("data-reveal","");el.style.setProperty("--reveal-delay","0ms");});
if(!reducedMotion&&"IntersectionObserver" in window){
  const revealObserver=new IntersectionObserver(entries=>entries.forEach(entry=>{
    if(entry.isIntersecting){entry.target.classList.add("in-view");revealObserver.unobserve(entry.target);}
  }),{rootMargin:"0px 0px -8% 0px",threshold:.08});
  revealNodes.forEach(el=>revealObserver.observe(el));
}else revealNodes.forEach(el=>el.classList.add("in-view"));
/* Hide the mobile dock while a keyboard is open; restore it on blur. */
const mobileDock=document.querySelector(".mobilenav");
document.querySelectorAll("input,textarea").forEach(field=>{
  field.addEventListener("focus",()=>mobileDock?.classList.add("is-hidden"));
  field.addEventListener("blur",()=>mobileDock?.classList.remove("is-hidden"));
});
document.getElementById('bellBtn')?.addEventListener('click',()=>goToSection('waiting',true));
document.getElementById('decisionBack')?.addEventListener('click',()=>{if(decision.req.id&&D.decision&&decision.req.id!==D.decision.id){loadDecision(D.decision);return;}goToSection('top');document.getElementById('heroCta')?.focus({preventScroll:true});});
/* Back/forward and a hash edited by hand land exactly like a nav
   click: instant scroll to the section, active capsule set, and the
   destination pinned so the scroll spy cannot rename the hash to a
   neighbouring section (Receipt #verify sits beside #key and above
   #history on the way). scrollRestoration is manual so the browser
   does not restore an old scroll position over this landing.
   pushState/replaceState never fire hashchange, so clicks and the
   spy do not re-enter here. An unknown hash is left alone. */
try{history.scrollRestoration='manual';}catch(e){}
function handleHashNavigation(){
  const id=(location.hash||'').slice(1);
  navTargetId=null;navLockUntil=0;initialHashId=id;initialSettled=true;userMoved=true;
  if(!id){
    unknownHashId=null;document.body.classList.remove('decision-screen');
    setActiveSection('top');window.scrollTo({top:0,behavior:'instant'});
    navPinned={id:'top',y:0};
    const top=document.getElementById('top');if(top)top.focus({preventScroll:true});
    return;
  }
  if(SECTION_IDS.includes(id)&&id!=='footer'){
    unknownHashId=null;
    document.body.classList.toggle('decision-screen',id==='decision');
    setActiveSection(id);
    const land=()=>{
      if((location.hash||'').slice(1)!==id)return;
      window.scrollTo({top:id==='decision'?0:navTargetY(document.getElementById(id)),behavior:'instant'});
      navPinned={id:id,y:window.scrollY};
      setActiveSection(id);
    };
    land();
    requestAnimationFrame(land);
    return;
  }
  unknownHashId=id; /* names no section: do not scroll, do not rewrite it */
}
window.addEventListener('popstate',handleHashNavigation);
window.addEventListener('hashchange',handleHashNavigation);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&document.body.classList.contains('decision-screen')){goToSection('top');document.getElementById('heroCta')?.focus({preventScroll:true});}});

/* keyboard decision flow (Linear-style triage keys), never while typing */
document.addEventListener("keydown",e=>{
  const t=e.target; if(e.repeat)return; if(t&&(t.tagName==="INPUT"||t.tagName==="TEXTAREA"||t.tagName==="SELECT"||t.isContentEditable))return;
  if(!document.getElementById("decision")?.contains(document.activeElement))return;
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  const k=e.key.toLowerCase();
  if(k==="y"){e.preventDefault();document.getElementById("approve")?.click();}
  if(k==="n"){e.preventDefault();document.getElementById("deny")?.click();}
});


/* Backend sandbox execution: server verifies the signed receipt, then runs
   an idempotent sandbox execution. No real money moves. */
$("executeSandbox").onclick=async()=>{
  const st=$("backendStatus"); if(!receipt){st.textContent="Tap yes first, then run the sandbox execution.";return;}
  st.textContent="Checking the receipt on the backend and running the sandbox execution.";
  try{
    const r=await fetch("/api/execute",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({receipt})});
    const j=await r.json();
    const ex=j.execution||j; st.textContent=j.ok?("Sandbox executed: $"+(ex.amountCents/100).toFixed(2)+" to "+ex.payee+". No real money moved."+(j.replayed?" Running it again returned the same sandbox execution, not a second one.":""))
      :("The backend refused it: "+plainError(j.error)+". Nothing was executed.");
  }catch(e){ console.error("sandbox execution failed",e); st.textContent="Could not reach the backend. Nothing was executed."; }
};
fetch("/api/health").then(r=>r.json()).then(j=>{ $("backendStatus").textContent=j.ok?"Backend is up. Sandbox mode only, so no real money moves."
  :"Backend did not answer just now. The decision card still works on this device; sandbox execution and the nine checks need the backend."; })
  .catch(()=>{ $("backendStatus").textContent="Backend did not answer just now. The decision card still works on this device; sandbox execution and the nine checks need the backend."; });

/* Judge Mode: nine live checks, plain results, no account. The checks
   always sign the fixed sample groceries fixture as a test yes; they
   never sign whatever happens to be loaded on the decision card, and
   they never answer that card. Every fetch times out after 10 seconds
   so a slow backend fails honestly instead of hanging the button. */
(function(){
  const btn=$("judgeRun"); if(!btn) return;
  const list=$("judgeList"), out=$("judgeOut");
  const timedFetch=async(path,opts,timeoutMs)=>{
    const ctl=new AbortController(); const timer=setTimeout(()=>ctl.abort(),timeoutMs||10000);
    try{
      const r=await fetch(path,Object.assign({},opts,{signal:ctl.signal}));
      let j=null; try{j=await r.json();}catch(e){}
      /* 404/405/413/429/5xx mean the backend could not be reached or
         did not answer as the sandbox. That is not a refusal verdict:
         only a real check answer (for example 422) may say refused. */
      if(r.status===404||r.status===405||r.status===413||r.status===429||r.status>=500){
        return {status:r.status,j:null,error:"unreachable"};
      }
      return {status:r.status,j:j,error:null};
    }catch(e){
      return {status:0,j:null,error:e&&e.name==="AbortError"?"timeout":"unreachable"};
    }finally{ clearTimeout(timer); }
  };
  const post=(path,body,timeoutMs)=>timedFetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)},timeoutMs);
  const get=path=>timedFetch(path,{method:"GET"});
  const noAnswer=res=>res.error==="timeout"?"did not answer within 10 seconds":"could not be reached";
  const sha256Hex=async text=>{
    const buf=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(x=>x.toString(16).padStart(2,"0")).join("");
  };
  btn.addEventListener("click",async()=>{
    btn.disabled=true; list.replaceChildren(); out.textContent="Running. Each check is real, against the live backend and the key on this device.";
    const t0=performance.now(); let passed=0; let testnetPassed=false;
    const step=(name,detail,ok)=>{const li=document.createElement("li");li.className=ok?"pass":"fail";
      const m=document.createElement("span");m.className="j-mark";m.textContent=ok?"✓":"✕";m.setAttribute("aria-hidden","true");
      const d=document.createElement("div");const b=document.createElement("b");b.textContent=name;
      const sm=document.createElement("small");sm.textContent=detail;d.append(b,sm);li.append(m,d);list.appendChild(li);
      if(ok)passed++; return ok;};
    try{
      const health=await get("/api/health");
      step("Backend is up, sandbox only",
        health.j?(health.j.ok&&health.j.mode==="sandbox"&&health.j.realMoney===false&&health.j.paymentRail===null
            ?"The backend answered and says it is sandbox only: no real money can move and no payment service is connected."
            :"The backend answered, but not as a sandbox with no real money, so this check fails.")
          :"Backend "+noAnswer(health)+". Nothing was executed.",
        !!(health.j&&health.j.ok&&health.j.mode==="sandbox"&&health.j.realMoney===false&&health.j.paymentRail===null));
      const quote=await get("/api/quote?payee=corner-shop&tool=shop.checkout");
      const q=quote.j&&quote.j.quote, ev=quote.j&&quote.j.evaluation;
      step("Price moved, agent must ask",
        q&&ev?("Quote "+money(q.quotedCents)+", now "+money(q.amountCents)+". The price changed, so the agent must ask you first ("+ev.reasons.map(plainError).join(", ")+").")
          :"Backend "+noAnswer(quote)+" for the quote check.",
        !!(quote.j&&quote.j.ok&&q&&q.quotedCents===900&&q.amountCents===980&&ev&&ev.action==="ask"&&ev.reasons.includes("price-changed")));
      ownerKey=await ensureOwnerKey();
      const fixture=Object.assign({},D.decision); /* fixed groceries, never the loaded card */
      const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(x=>x.toString(16).padStart(2,"0")).join("");
      const terms=E.makeTerms(fixture,Math.floor(Date.now()/1000)+HOLD_SECS,nonce);
      const canonical=E.canonicalTerms(terms);
      const signature=await S.signTerms(ownerKey,canonical);
      const rcpt={v:2,terms,canonical,signature,publicKeyB64:ownerKey.publicKeyB64,fingerprint:ownerKey.fingerprint,createdAt:new Date().toISOString()};
      const localOk=!!signature&&(await S.verifyReceipt(rcpt)).ok;
      step("A test yes signs the exact terms",
        money(fixture.amountCents)+" to "+fixture.payee+", signed with the key on this device. Checked on this device: "+(localOk?"the signature matches exactly this amount, payee, tool and expiry time.":"the signature did not match.")+" This test yes does not answer the request on the decision card.",
        localOk);
      const verify=await post("/api/verify-receipt",{receipt:rcpt});
      const vt=verify.j&&verify.j.terms;
      step("Server checks the receipt",
        verify.j&&verify.j.ok&&vt?("Valid for exactly "+money(vt.amountCents)+", "+vt.payee+", "+vt.tool+".")
          :verify.j?("Server refused it: "+plainError(verify.j.error)+".")
          :"Backend "+noAnswer(verify)+" for the receipt check.",
        !!(verify.j&&verify.j.ok&&verify.j.verified===true&&vt&&vt.amountCents===fixture.amountCents&&vt.payee===fixture.payee&&vt.tool===fixture.tool));
      const tampered=JSON.parse(JSON.stringify(rcpt)); tampered.terms.amountCents=fixture.amountCents+1;
      const bad=await post("/api/verify-receipt",{receipt:tampered});
      /* tamper rejection is the expected result */
      step("One cent more is refused",
        "Changed "+money(fixture.amountCents)+" to "+money(fixture.amountCents+1)+" after signing. "+(bad.j?("Server refused it: "+plainError(bad.j.error)+"."):"Backend "+noAnswer(bad)+", so this was not proven."),
        bad.status===422&&!!(bad.j&&bad.j.ok===false));
      const exec1=await post("/api/execute",{receipt:rcpt});
      const exec2=await post("/api/execute",{receipt:rcpt});
      const id1=exec1.j&&exec1.j.execution&&exec1.j.execution.executionId;
      const id2=exec2.j&&exec2.j.execution&&exec2.j.execution.executionId;
      step("Sandbox execution runs once in this server instance",
        id1&&id2?("The same receipt was sent twice and gave the same sandbox execution both times. No payment was sent either time, and the second send was "+(exec2.j.replayed===true?"recognised as a repeat, not a new execution.":"not recognised as a repeat, so this check fails."))
          :(exec1.j&&exec1.j.error)?("The server refused the sandbox execution: "+plainError(exec1.j.error)+", so this was not proven.")
          :(exec2.j&&exec2.j.error)?("The server refused the second sandbox execution: "+plainError(exec2.j.error)+", so this was not proven.")
          :"Backend "+noAnswer(id1?exec2:exec1)+" for the sandbox execution, so this was not proven.",
        !!(id1&&id1===id2&&exec1.j.ok&&exec2.j.ok&&exec1.j.paymentSent===false&&exec2.j.paymentSent===false&&exec2.j.replayed===true));
      const rec=(exec1.j&&exec1.j.execution&&exec1.j.execution.chainEntry)?exec1.j.execution
        :(exec2.j&&exec2.j.execution?exec2.j.execution:null);
      let hashOk=false,hashDetail="The execute answer carried no log entry to check, so this was not proven.";
      if(rec&&rec.chainPrev&&rec.chainEntry&&rec.receiptHash&&rec.executionId){
        const hf=fields=>fields.map(v=>{const t=String(v);return t.length+":"+t;}).join("|");
        const recomputed=await sha256Hex(hf(["secondyes-log-entry",rec.chainPrev,rec.executionId,rec.status,rec.amountCents,rec.currency,rec.payee,rec.tool,rec.nonce,rec.expiry,rec.fingerprint,rec.receiptHash,rec.recordedAtEpochSec]));
        hashOk=recomputed===rec.chainEntry;
        hashDetail=hashOk?("Checked on this device: this log entry still matches its own details and the entry before it. Editing an old entry would break that match. The server log itself is kept in memory and can reset.")
          :"Checked on this device: this log entry does not match its details and the entry before it, so the log entry cannot be trusted.";
      }
      step("Execution log entry checks out",hashDetail,hashOk);
      const tn=await get("/api/testnet");
      step("Testnet rail answers, nothing sent",
        tn.j&&tn.j.ok?("The Base Sepolia test network answered at block "+tn.j.blockNumber+". Read-only: no wallet was used and nothing was sent.")
          :tn.j?("Testnet check failed: "+plainError(tn.j.error)+". Nothing was sent.")
          :"Backend "+noAnswer(tn)+" for the testnet check. Nothing was sent.",
        !!(tn.j&&tn.j.ok&&tn.j.chainId===84532&&typeof tn.j.blockNumber==="number"&&tn.j.sentTransaction===false));
      const ex=await post("/api/testnet-execute",{receipt:rcpt},45000);
      const j=ex.j||{};
      if(j.error)console.error("testnet execute",j.error,j.detail||"");
      step("Agent executes live on testnet",
        j.ok?("On the Base Vibenet test network, a signed test transfer"+(j.amountTestEth?" of "+j.amountTestEth+" test ETH":"")+" finished successfully"+(j.blockNumber?" in block "+j.blockNumber:"")+" (test transaction "+String(j.txHash||"").slice(0,18)+"…). It ran only after the signed test receipt above was sent with the request. Test token, no value, and the test network can reset.")
          :ex.j?("Testnet transfer did not finish: "+plainError(j.error)+". Sandbox checks above still stand.")
          :"Backend "+noAnswer(ex)+" for the testnet transfer, so this was not proven. Sandbox checks above still stand.",
        !!(j.ok&&j.status==="success"&&j.txHash));
      testnetPassed=!!(j.ok&&j.status==="success"&&j.txHash);
    }catch(e){
      console.error("judge check could not run",e);
      step("A check could not run","This device could not finish a check: "+plainError(e&&e.message)+". The checks above still stand as shown.",false);
    }
    const secs=((performance.now()-t0)/1000).toFixed(1);
    out.textContent=passed+" of 9 checks passed in "+secs+" seconds. "+(testnetPassed?"Check 9 sent worthless test ETH on Base Vibenet. ":"")+"No merchant is connected and no real money moved.";
    btn.disabled=false; btn.textContent="Run the nine checks again";
  });
  /* The hero button starts the checks, not only scrolls to section 10
     and waits for a second click. The generic anchor controller
     scrolls and moves focus; this starts the run once the trip is
     under way. Disabled state prevents a double run. */
  const heroJudge=$("heroJudge");
  if(heroJudge)heroJudge.addEventListener("click",()=>{
    window.setTimeout(()=>{if(!btn.disabled)btn.click();},reducedMotion?0:350);
  });
})();

/* Agent spec layer facade: the same page functions the buttons use, exposed for
   site-actions.js (website_* tools). Reading state changes nothing. Staging a
   request loads it on the decision card exactly like the queue buttons do; it
   never approves, signs or pays, and focus returns to where the visitor was. */
window.SecondYesPage={
  getState(){
    snapshotDecision(); /* current card amount/answer, never stale */
    const describe=(r)=>{
      const saved=decisionsById[r.id];
      const req=saved?saved.req:r;
      const evaluation=E.evaluate(policy,req);
      const decidedState=saved?saved.decided:null;
      const status=decidedState==="yes"?"approved":decidedState==="no"?"stopped"
        :decidedState==="expired"?"expired"
        :evaluation.action==="auto"?"already-paid-under-rules":"pending";
      return {
        id:req.id||null,title:req.title||null,
        payee:req.payee,tool:req.tool,
        quotedCents:req.quotedCents,amountCents:req.amountCents,
        evaluation:evaluation,
        status:status,
        decided:decidedState,
        holdExpiresEpochSec:saved?saved.expiry:null,
        receiptSigned:!!(saved&&saved.receipt)
      };
    };
    const requests=[D.decision,...D.queue].map(describe);
    return {
      decisionState:decision.state,
      decided:decided,
      receiptSigned:!!receipt,
      currentRequest:requests.find(r=>r.id===currentReqId)||requests[0],
      requests:requests,
      holdExpiresEpochSec:decision.expiry,
      paymentSent:false
    };
  },
  stagePaymentRequest(payee,tool){
    const entry=[D.decision,...D.queue].find(r=>r.payee===payee&&r.tool===tool);
    if(!entry||signing) return false;
    /* Only a pending ask request can be staged. Auto, approved, stopped
       and expired requests are refused here too, not just in the action
       check, so staging can never claim awaiting-owner-yes falsely. */
    const state=window.SecondYesPage.getState().requests.find(r=>r.id===entry.id);
    if(!state||state.status!=="pending") return false;
    if(state.amountCents!==entry.amountCents) return false;
    const active=document.activeElement;
    loadDecision(entry);
    if(active&&active!==document.body&&active.focus) active.focus({preventScroll:true});
    return true;
  }
};
