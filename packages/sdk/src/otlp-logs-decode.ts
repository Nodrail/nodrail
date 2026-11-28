import {
  byContentType,
  each,
  fields,
  jsonAttributes,
  protoAttributes,
  scalar,
  text,
} from "./otlp-decode.ts";
import { jsonValueAttributes, valueAttributes } from "./otlp-metrics-decode.ts";

/**
 * Reading OTLP/HTTP log export bodies, protobuf or JSON: each record's
 * times, its body when it is a string, its event name and its attributes,
 * doubles included, as text. A body that isn't an export throws.
 */

export type LogRecordPoint = {
  /** Nanoseconds since the epoch, as decimal text; "0" when not set. */
  time: string;
  observed: string;
  /** The body when it is a string (Claude Code puts the event name there). */
  body: string | null;
  /** LogRecord.event_name, when the exporter sets it. */
  eventName: string | null;
  attributes: Record<string, string>;
};

export type ReceivedLogs = {
  resource: Record<string, string>;
  records: LogRecordPoint[];
};

const malformed = () => new Error("not an OTLP logs export");

/** A string AnyValue's text, or null for any other kind. */
function stringValue(bytes: Uint8Array | undefined) {
  if (!bytes) return null;
  const string = fields(bytes).find((one) => one.field === 1 && one.bytes);
  return string ? text(string.bytes) : null;
}

function protoRecord(bytes: Uint8Array): LogRecordPoint {
  const parts = fields(bytes);
  const fixed = (field: number) =>
    (
      parts.find((part) => part.field === field && part.wire === 1)?.value ?? 0n
    ).toString();
  const name = parts.find((part) => part.field === 12 && part.bytes)?.bytes;
  return {
    time: fixed(1),
    observed: fixed(11),
    body: stringValue(parts.find((part) => part.field === 5)?.bytes),
    eventName: name ? text(name) : null,
    attributes: valueAttributes(parts, 6),
  };
}

function fromProtobuf(body: Uint8Array): ReceivedLogs[] {
  return each(fields(body), 1).map((resourceLogs) => {
    const parts = fields(resourceLogs.bytes!);
    const resource = each(parts, 1)[0]?.bytes;
    return {
      resource: resource ? protoAttributes(fields(resource), 1) : {},
      records: each(parts, 2).flatMap((scope) =>
        each(fields(scope.bytes!), 2).map((record) =>
          protoRecord(record.bytes!),
        ),
      ),
    };
  });
}

type JsonRecord = {
  timeUnixNano?: unknown;
  observedTimeUnixNano?: unknown;
  body?: { stringValue?: unknown };
  eventName?: unknown;
  attributes?: unknown;
};

function fromJson(body: Uint8Array): ReceivedLogs[] {
  const parsed = JSON.parse(text(body)) as { resourceLogs?: unknown };
  if (!Array.isArray(parsed?.resourceLogs)) throw malformed();
  return (
    parsed.resourceLogs as {
      resource?: { attributes?: unknown };
      scopeLogs?: { logRecords?: JsonRecord[] }[];
    }[]
  ).map((resourceLogs) => ({
    resource: jsonAttributes(resourceLogs.resource?.attributes),
    records: (resourceLogs.scopeLogs ?? []).flatMap((scope) =>
      (scope.logRecords ?? []).map((record) => ({
        time: scalar(record.timeUnixNano, "0"),
        observed: scalar(record.observedTimeUnixNano, "0"),
        body:
          typeof record.body?.stringValue === "string"
            ? record.body.stringValue
            : null,
        eventName:
          typeof record.eventName === "string" && record.eventName !== ""
            ? record.eventName
            : null,
        attributes: jsonValueAttributes(record.attributes),
      })),
    ),
  }));
}

/** The log records in an export body, by its content type. */
export function decodeLogs(
  body: Uint8Array,
  contentType: string,
): ReceivedLogs[] {
  return byContentType(
    body,
    contentType,
    { json: fromJson, protobuf: fromProtobuf },
    malformed,
  );
}
