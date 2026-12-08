"use client";

import { useCallback, useState } from "react";
import type { ActionResult } from "@/components/app/action-result";
import { Card } from "@/components/app/card";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import {
  DataActionsCell,
  DataActionsHeading,
  DataEmpty,
  DataTable,
  DataTitle,
} from "@/components/app/data-table";
import { FormField } from "@/components/app/form-field";
import { Callout, FormHint } from "@/components/app/note";
import { RowActions } from "@/components/app/row-actions";
import { SecretDialog } from "@/components/app/secret-dialog";
import { StatusBadge } from "@/components/app/status-badge";
import type { Tone } from "@/components/app/tones";
import {
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  type CreatedWebhookDto,
  type WebhookDeliveryDto,
  type WebhookDeliveryState,
  type WebhookEndpointDto,
  type WebhookListDto,
} from "@/contracts/v1/webhooks";
import { timeAgo } from "@/lib/time";
import {
  createWebhookAction,
  deleteWebhookAction,
  testWebhookAction,
} from "../actions";

const stateLooks: Record<WebhookDeliveryState, { tone: Tone; label: string }> =
  {
    pending: { tone: "info", label: "Queued" },
    sending: { tone: "info", label: "Sending" },
    delivered: { tone: "success", label: "Delivered" },
    failed: { tone: "danger", label: "Failed" },
    dropped: { tone: "neutral", label: "Dropped" },
  };

function DeliveryLine({ delivery }: { delivery: WebhookDeliveryDto }) {
  const { tone, label } = stateLooks[delivery.state];
  const retry =
    delivery.state === "pending" &&
    delivery.attempts > 0 &&
    delivery.nextAttemptAt
      ? ` · retries ${timeAgo(delivery.nextAttemptAt)}`
      : "";
  return (
    <li className="flex flex-wrap items-center gap-2 text-ui">
      <StatusBadge tone={tone}>{label}</StatusBadge>
      <code>{delivery.type}</code>
      <small>
        {timeAgo(delivery.createdAt)} · {delivery.attempts}{" "}
        {delivery.attempts === 1 ? "attempt" : "attempts"}
        {delivery.lastError ? ` · ${delivery.lastError}` : ""}
        {retry}
      </small>
    </li>
  );
}

function EndpointRow({
  workspace,
  endpoint,
}: {
  workspace: string;
  endpoint: WebhookEndpointDto;
}) {
  return (
    <tr>
      <td>
        <DataTitle>{endpoint.name}</DataTitle>
        <small>
          {endpoint.url} · secret <code>…{endpoint.secretHint}</code>
        </small>
      </td>
      <td>
        {endpoint.deliveries.length ? (
          <ul
            className="grid gap-1"
            aria-label={`Last deliveries to ${endpoint.name}`}
          >
            {endpoint.deliveries.map((delivery) => (
              <DeliveryLine key={delivery.id} delivery={delivery} />
            ))}
          </ul>
        ) : (
          "No deliveries yet"
        )}
      </td>
      <DataActionsCell>
        <RowActions
          name={endpoint.name}
          items={[
            {
              label: "Send test event…",
              confirm: {
                kicker: "Webhook",
                title: `Send a test event to “${endpoint.name}”?`,
                confirmLabel: "Send test event",
                confirmVariant: "default",
                action: () => testWebhookAction(workspace, endpoint.id),
                children: (
                  <p>
                    A signed <code>webhook.test</code> event goes to{" "}
                    {endpoint.url}. Its delivery shows here.
                  </p>
                ),
              },
            },
            {
              label: "Delete…",
              destructive: true,
              confirm: {
                kicker: "Webhook",
                title: `Delete “${endpoint.name}”?`,
                confirmLabel: "Delete webhook",
                action: () => deleteWebhookAction(workspace, endpoint.id),
                children: (
                  <p>
                    Nothing more goes to it, and what is still queued for it is
                    dropped. A notification that names it sends nothing until a
                    webhook of that name is added again.
                  </p>
                ),
              },
            },
          ]}
        />
      </DataActionsCell>
    </tr>
  );
}

function AddWebhook({
  workspace,
  onCreated,
}: {
  workspace: string;
  onCreated: (created: CreatedWebhookDto) => void;
}) {
  const show = useCallback(
    (result: Extract<ActionResult<CreatedWebhookDto>, { status: "ok" }>) => {
      if (result.data) onCreated(result.data);
    },
    [onCreated],
  );
  return (
    <ConfirmDialog
      kicker="Webhook"
      title="Add a webhook"
      triggerLabel="Add webhook"
      triggerVariant="default"
      confirmLabel="Add webhook"
      confirmVariant="default"
      action={createWebhookAction.bind(null, workspace)}
      onSuccess={show}
    >
      <FormField
        id="webhook-name"
        name="name"
        label="Name"
        maxLength={63}
        autoComplete="off"
        autoFocus
        required
        hint="What nodrail.yaml names in to: { webhook: <name> }, such as ops-alerts."
      />
      <FormField
        id="webhook-url"
        name="url"
        label="URL"
        type="url"
        maxLength={2000}
        autoComplete="off"
        required
        hint="An https:// address your receiver listens on."
      />
    </ConfirmDialog>
  );
}

/** Settings → Webhooks: where a revision's webhook notifications go. */
export function WebhooksCard({
  workspace,
  list,
}: {
  workspace: string;
  list: WebhookListDto;
}) {
  const [created, setCreated] = useState<CreatedWebhookDto | null>(null);
  return (
    <Card
      title="Webhooks"
      description="Signed events out: a job attempt that ended, a gate or budget that held a call, a run that was stopped. A notification in nodrail.yaml names the webhook and the fields it sends."
      action={
        list.configured ? (
          <AddWebhook workspace={workspace} onCreated={setCreated} />
        ) : null
      }
    >
      {list.configured ? null : (
        <Callout tone="warning" title="This deployment can't sign webhooks">
          Set <code>WEBHOOK_SECRETS_KEY</code> (32 or more random characters) on
          the server to add webhooks.
        </Callout>
      )}
      {list.endpoints.length ? (
        <DataTable aria-label="Webhooks">
          <thead>
            <tr>
              <th>Webhook</th>
              <th>Last deliveries</th>
              <DataActionsHeading />
            </tr>
          </thead>
          <tbody>
            {list.endpoints.map((endpoint) => (
              <EndpointRow
                key={endpoint.id}
                workspace={workspace}
                endpoint={endpoint}
              />
            ))}
          </tbody>
        </DataTable>
      ) : (
        <DataEmpty>
          <b>No webhooks yet</b>
          Add one, then send events to it from a notification in nodrail.yaml.
        </DataEmpty>
      )}
      {created ? (
        <SecretDialog
          key={created.endpoint.id}
          dialogLabel="Webhook ready"
          title={`Webhook “${created.endpoint.name}” added`}
          secretLabel="Signing secret"
          secret={created.secret}
          onDone={() => setCreated(null)}
          instructions={
            <FormHint>
              Check each delivery&apos;s <code>{SIGNATURE_HEADER}</code> with
              this secret, and drop an <code>{EVENT_ID_HEADER}</code> you have
              seen. It isn&apos;t shown again.
            </FormHint>
          }
        />
      ) : null}
    </Card>
  );
}
