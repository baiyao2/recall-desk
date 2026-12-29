// Verify live Meko Cloud connectivity and print datapacks + tools.
// Usage: MEKO_API_KEY=mko_tkn_... node scripts/verify-meko.mjs
import { MekoClient } from "../lib/meko-client.mjs";

const c = new MekoClient({ apiKey: process.env.MEKO_API_KEY, datapackId: process.env.MEKO_DATAPACK_ID });
if (!c.apiKey) { console.error("Set MEKO_API_KEY"); process.exit(1); }
console.log("MCP URL:", c.url);
const tools = await c.listTools();
console.log("tools:", tools.length, tools.map((t) => t.name).slice(0, 40).join(", "));
const dps = await c.callTool("datapack_list", {});
console.log("datapacks:", JSON.stringify(dps).slice(0, 1500));
