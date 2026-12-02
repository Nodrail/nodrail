import { listReceipts } from "@/server/modules/runs/receipts";
import { receiptsApiQuery } from "@/contracts/v1/public-api";
import { publicRoute } from "@/server/public-api/route";
import { page } from "@/server/public-api/wire";

export const GET = publicRoute(
  { scope: "read", access: "read", query: receiptsApiQuery },
  async (context, call) => {
    const found = await listReceipts(context, call.environment, call.query);
    return page(found.items, found.nextCursor);
  },
);
