/**
 * Tender alerts from your mailbox (GeM, state portals, tender services): each new alert mail is read once, its tenders
 * become signals for the businesses that can bid or sell to the winner. pnpm opps runs this itself before collecting;
 * this runs it alone. Prints counts only (Actions logs are public).
 *   pnpm tenders:mail
 */
import "dotenv/config";
import { loadPack } from "@tell/config";
import { runTenderMail } from "@tell/deliver";

const r = await runTenderMail(await loadPack());
console.log(r.status === "ok" ? `tender mail: mails=${r.mails} tenders=${r.tenders}` : `tender mail: skipped (${r.reason})`);
