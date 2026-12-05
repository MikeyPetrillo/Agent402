// A seller's documents (manifest, OpenAPI, registry item, 402 body, stored row)
// and the index's readers of each, for scripts/test-outside-text.js: every field
// of every document is replaced in turn with a long text.
import * as index from "../../src/x402-index.js";
import * as mppIndex from "../../src/mpp-index.js";
import * as quote from "../../src/x402-live-quote.js";
import * as listing from "../../src/listing-text.js";

const O = "https://a.example";
const accept = {scheme:"exact",network:"eip155:8453",asset:"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",amount:"1000",maxAmountRequired:"1000",payTo:"0x"+"a".repeat(40),description:"d",resource:O+"/api/x",mimeType:"application/json",extra:{name:"USD Coin",version:"2"}};
const schema={type:"object",required:["q"],properties:{q:{type:"string",description:"query",example:"x",pattern:"a"}}};
const docs = {
 manifest:{name:"n",description:"d",version:"1",x402Version:2,docs:O+"/docs",payTo:accept.payTo,network:"base",resources:[O+"/api/x","GET /y"],endpoints:[{method:"POST",path:"/api/x",name:"n",description:"d",price:"$0.01",priceUsd:"0.01",tags:["a"],category:"c",network:"base",inputSchema:schema,input_schema:schema,accepts:[accept],resource:O+"/api/x",url:O+"/api/x"}],tools:[{name:"t",endpoint:"/t",method:"GET",price:"0.01",description:"x"}],free_endpoints:["/f"],pricing:{default:"$0.01"}},
 single:{x402Version:2,resource:{url:O+"/x",description:"d",method:"GET"},accepts:[accept],price:"0.01",name:"n",description:"d",endpoint:"/x"},
 openapi:{openapi:"3.0.0",info:{title:"t",version:"1",description:"d","x-guidance":"g"},servers:[{url:O+"/v1"}],tags:[{name:"a",description:"b"}],paths:{"/api/x/{id}":{post:{operationId:"op",summary:"s",description:"d",tags:["a"],externalDocs:{url:O+"/d"},"x-payment-info":{price:"0.01",currency:"USD",protocols:["x402"],amount:"1000",payTo:accept.payTo,offers:[accept]},"x-price":"$0.01",parameters:[{name:"id",in:"path",required:true,schema:{type:"string"},example:"1"}],requestBody:{required:true,content:{"application/json":{schema,example:{q:"x"}}}},responses:{200:{description:"ok",content:{"application/json":{schema}}},402:{description:"Payment Required"}}}}}},
 bazaar:{resource:O+"/api/x",type:"http",x402Version:2,lastUpdated:"2026-01-01",description:"d",accepts:[accept],metadata:{name:"n",description:"d",input:schema},extensions:{bazaar:{info:{input:{type:"http",method:"GET",queryParams:{q:"x"}},output:{example:{a:"b"}}},schema}},quality:{l30DaysTotalCalls:"1"}},
 live:{x402Version:2,error:"e",resource:{url:O+"/x",description:"d",mimeType:"m"},accepts:[accept],extensions:{bazaar:{info:{input:{method:"GET"}},schema}}},
 row:{slug:"s",name:"n",route:"GET /x",method:"GET",path:"/x",description:"d",tags:["a"],price:"0.01",category:"c",seller:O,origin:O,url:O+"/x",docsUrl:O+"/d",networks:["eip155:8453"],payToByNetwork:{"eip155:8453":accept.payTo},homepage:O}};
const FIELD_READERS = {manifest:[["normaliseManifestTools",d=>index.normaliseManifestTools(d,O)],["dropFree",d=>index.dropDeclaredFreeEndpoints([{route:"GET /f",path:"/f"}],d)],["probeTarget",d=>mppIndex.probeTargetFromDiscovery(d)],["merge",d=>{const t=index.normaliseManifestTools(d,O);index.mergeManifestIntoTools(t,t);index.paywallProbeOrder(t);index.quoteProbeCapFor(t);for(const r of t||[]){listing.serveSellerRow(r);quote.probeAttemptsFor(O,r);quote.probeTargetsFor(O,r)}}]],
 single:[["single",d=>index.singleResourceManifestTool(d,O)]],
 openapi:[["normaliseOpenapiTools",d=>{const t=index.normaliseOpenapiTools(d,O);for(const r of t||[]){listing.serveSellerRow(r);quote.probeAttemptsFor(O,r)}index.mergeOpenapiIntoBazaar(t,t)}],["hasPaymentSignal",d=>index.openapiHasPaymentSignal(d)],["routes",d=>index.openapiAllOperationRoutes(d,O)],["opPayment",d=>index.openapiOperationPayment(Object.values(Object.values(d.paths||{})[0]||{})[0])],["examples",d=>index.openapiProbeExamples(d,O,new Map())],["keys",d=>index.unknownPaymentishKeys(d)],["probeT",d=>mppIndex.probeTargetFromDiscovery(d)]],
 bazaar:[["bazaarItemToTool",d=>{const t=index.bazaarItemToTool(d,O);if(t){listing.serveSellerRow(t);index.synthManifestFromBazaar(O,[t])}}]],
 live:[["accepts",d=>{const a=quote.acceptsFromLive402({body:JSON.stringify(d)});quote.quoteFromAccepts(a);quote.unfillableExtensionOf(d);quote.acceptsOfChallenge(d);index.paymentFieldsFromAccepts(d.accepts)}],["header",d=>quote.challengeFromLive402({header:Buffer.from(JSON.stringify(d)).toString("base64")})]],
 row:[["serve",d=>listing.serveSellerRow(d)],["probe",d=>quote.probeAttemptsFor(O,d)],["paid",d=>{index.sellerMarksPaid(d);index.quoteProbeVerbsFor(d)}]]};

const leaves = (o, at = []) => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => [...(Array.isArray(o) ? [] : [{ at, rename: k }]), ...leaves(v, [...at, k])]) : [{ at }]);
/** The document with one value, or one key, replaced by `text`. */
function withField(doc, { at, rename }, text) {
  const copy = structuredClone(doc);
  let o = copy;
  if (rename !== undefined) { for (const k of at) o = o[k]; const v = o[rename]; delete o[rename]; o[text] = v; return copy; }
  for (const k of at.slice(0, -1)) o = o[k];
  o[at.at(-1)] = text;
  return copy;
}
/** Every reading: { label, run(text) }. */
export function sellerFieldReadings() {
  const out = [];
  for (const [kind, doc] of Object.entries(docs)) for (const field of leaves(doc)) for (const [name, read] of FIELD_READERS[kind]) {
    out.push({ label: `${name} with a long ${kind} ${[...field.at, ...(field.rename === undefined ? [] : [`${field.rename} (the key)`])].join(".")}`, run: (text) => { const d = withField(doc, field, text); try { read(d); } catch { /* a refusal is an answer */ } } });
  }
  return out;
}
