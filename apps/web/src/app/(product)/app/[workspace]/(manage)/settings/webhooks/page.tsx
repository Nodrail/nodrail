import type { Metadata } from "next";
import { WebhooksCard } from "@/features/webhooks/components/webhooks-card";
import { openManagePage } from "@/features/shell/components/manage-section";
import { readForPage } from "@/features/shell/load-view";
import { listWebhooks } from "@/server/modules/webhooks";

export const metadata: Metadata = { title: "Webhooks" };

export default async function WebhooksPage({
  params,
}: PageProps<"/app/[workspace]/settings/webhooks">) {
  const { workspace } = await params;
  const { header } = await openManagePage(workspace, "settings", "webhooks");
  const list = await readForPage(workspace, listWebhooks);
  return (
    <>
      {header}
      <WebhooksCard workspace={workspace} list={list} />
    </>
  );
}
