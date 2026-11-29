import { environmentQuery } from "@/contracts/v1/public-api";
import { updateVerifier } from "@/server/modules/evidence/verifiers";
import { publicRoute } from "@/server/public-api/route";

/** Lets a verifier's workflow send PR outcomes, or stops it; admins only. */
export const PATCH = publicRoute<{ id: string }>(
  { scope: "rules:write", access: "write", query: environmentQuery },
  (context, call) => updateVerifier(context, call.params.id, call.body),
);
