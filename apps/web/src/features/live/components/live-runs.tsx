import { readForPage } from "@/features/shell/load-view";
import { appPath } from "@/lib/product-path";
import { listActiveRuns } from "@/server/modules/coordination";
import { ActiveRuns } from "./active-runs";

/** Activity's Live view: the runs working in this environment now. */
export async function LiveRuns({
  workspace,
  environment,
}: {
  workspace: string;
  environment: string;
}) {
  const active = await readForPage(workspace, (context) =>
    listActiveRuns(context, environment),
  );
  return <ActiveRuns active={active} base={appPath(workspace, environment)} />;
}
