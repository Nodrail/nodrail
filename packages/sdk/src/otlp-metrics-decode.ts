import {
  byContentType,
  each,
  fields,
  jsonAttributes,
  protoAttributes,
  scalar,
  text,
  type Field,
} from "./otlp-decode.ts";

/**
 * Reading OTLP/HTTP metric export bodies, protobuf or JSON: the sum and
 * gauge data points with their attributes, times, value and temporality.
 * Histograms, summaries and exemplars are skipped. Attribute values are
 * read as text, doubles included; a body that isn't an export throws.
 */

export type Temporality = "delta" | "cumulative" | "unspecified";

export type MetricPoint = {
  name: string;
  kind: "sum" | "gauge";
  /** A sum's aggregation temporality; a gauge's is unspecified. */
  temporality: Temporality;
  /** Nanoseconds since the epoch, as decimal text; "0" when not set. */
  start: string;
  time: string;
  /** The value, or null when the point carries none. */
  value: number | null;
  attributes: Record<string, string>;
};

export type ReceivedMetrics = {
  resource: Record<string, string>;
  points: MetricPoint[];
};

const malformed = () => new Error("not an OTLP metrics export");

const temporalityOf = (value: unknown): Temporality =>
  value === 1 || value === "1" || value === "AGGREGATION_TEMPORALITY_DELTA"
    ? "delta"
    : value === 2 ||
        value === "2" ||
        value === "AGGREGATION_TEMPORALITY_CUMULATIVE"
      ? "cumulative"
      : "unspecified";

/** A fixed64 field's bits as an IEEE-754 double. */
export function doubleOf(bits: bigint) {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(64, bits));
  return view.getFloat64(0);
}

/**
 * Key-value attributes with doubles too: AnyValue's double (field 4) as
 * the shortest text that reads back as it, besides what protoAttributes
 * reads. Other kinds, and doubles that aren't finite, are skipped.
 */
export function valueAttributes(list: Field[], field: number) {
  const out = protoAttributes(list, field);
  for (const pair of each(list, field)) {
    const parts = fields(pair.bytes!);
    const key = parts.find((one) => one.field === 1)?.bytes;
    const value = parts.find((one) => one.field === 2)?.bytes;
    if (!key || !value) continue;
    const double = fields(value).find(
      (one) => one.field === 4 && one.wire === 1,
    );
    const read = double ? doubleOf(double.value!) : NaN;
    if (Number.isFinite(read)) out[text(key)] = String(read);
  }
  return out;
}

/** JSON attributes with doubles too (`doubleValue`). */
export function jsonValueAttributes(list: unknown) {
  const out = jsonAttributes(list);
  if (!Array.isArray(list)) return out;
  for (const { key, value } of list as {
    key?: unknown;
    value?: { doubleValue?: unknown };
  }[]) {
    const double = value?.doubleValue;
    if (typeof key !== "string") continue;
    if (typeof double === "number" && Number.isFinite(double))
      out[key] = String(double);
    else if (typeof double === "string" && Number.isFinite(Number(double)))
      out[key] = String(Number(double));
  }
  return out;
}

const timeOf = (value: bigint | undefined) => (value ?? 0n).toString();

function protoPoint(
  bytes: Uint8Array,
  metric: Pick<MetricPoint, "name" | "kind" | "temporality">,
): MetricPoint {
  const parts = fields(bytes);
  const one = (field: number, wire: number) =>
    parts.find((part) => part.field === field && part.wire === wire);
  const double = one(4, 1);
  const integer = one(6, 1);
  return {
    ...metric,
    start: timeOf(one(2, 1)?.value),
    time: timeOf(one(3, 1)?.value),
    value: double
      ? doubleOf(double.value!)
      : integer
        ? Number(BigInt.asIntN(64, integer.value!))
        : null,
    attributes: valueAttributes(parts, 7),
  };
}

function protoMetric(bytes: Uint8Array): MetricPoint[] {
  const parts = fields(bytes);
  const name = text(parts.find((part) => part.field === 1)?.bytes);
  const gauge = each(parts, 5)[0];
  const sum = each(parts, 7)[0];
  if (gauge)
    return each(fields(gauge.bytes!), 1).map((point) =>
      protoPoint(point.bytes!, {
        name,
        kind: "gauge",
        temporality: "unspecified",
      }),
    );
  if (!sum) return [];
  const sumParts = fields(sum.bytes!);
  const temporality = temporalityOf(
    Number(sumParts.find((part) => part.field === 2 && part.wire === 0)?.value),
  );
  return each(sumParts, 1).map((point) =>
    protoPoint(point.bytes!, { name, kind: "sum", temporality }),
  );
}

function fromProtobuf(body: Uint8Array): ReceivedMetrics[] {
  return each(fields(body), 1).map((resourceMetrics) => {
    const parts = fields(resourceMetrics.bytes!);
    const resource = each(parts, 1)[0]?.bytes;
    return {
      resource: resource ? protoAttributes(fields(resource), 1) : {},
      points: each(parts, 2).flatMap((scope) =>
        each(fields(scope.bytes!), 2).flatMap((metric) =>
          protoMetric(metric.bytes!),
        ),
      ),
    };
  });
}

type JsonPoint = Record<string, unknown>;
type JsonMetric = {
  name?: unknown;
  sum?: { dataPoints?: unknown; aggregationTemporality?: unknown };
  gauge?: { dataPoints?: unknown };
};

const numberOf = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const read = Number(value);
    return Number.isFinite(read) ? read : null;
  }
  return null;
};

function jsonPoints(
  list: unknown,
  metric: Pick<MetricPoint, "name" | "kind" | "temporality">,
): MetricPoint[] {
  if (!Array.isArray(list)) return [];
  return (list as JsonPoint[]).map((point) => ({
    ...metric,
    start: scalar(point.startTimeUnixNano, "0"),
    time: scalar(point.timeUnixNano, "0"),
    value: numberOf(point.asDouble) ?? numberOf(point.asInt),
    attributes: jsonValueAttributes(point.attributes),
  }));
}

function jsonMetric(metric: JsonMetric): MetricPoint[] {
  const name = scalar(metric.name);
  if (metric.gauge)
    return jsonPoints(metric.gauge.dataPoints, {
      name,
      kind: "gauge",
      temporality: "unspecified",
    });
  if (!metric.sum) return [];
  return jsonPoints(metric.sum.dataPoints, {
    name,
    kind: "sum",
    temporality: temporalityOf(metric.sum.aggregationTemporality),
  });
}

function fromJson(body: Uint8Array): ReceivedMetrics[] {
  const parsed = JSON.parse(text(body)) as { resourceMetrics?: unknown };
  if (!Array.isArray(parsed?.resourceMetrics)) throw malformed();
  return (
    parsed.resourceMetrics as {
      resource?: { attributes?: unknown };
      scopeMetrics?: { metrics?: JsonMetric[] }[];
    }[]
  ).map((resourceMetrics) => ({
    resource: jsonAttributes(resourceMetrics.resource?.attributes),
    points: (resourceMetrics.scopeMetrics ?? []).flatMap((scope) =>
      (scope.metrics ?? []).flatMap(jsonMetric),
    ),
  }));
}

/** The data points in a metrics export body, by its content type. */
export function decodeMetrics(
  body: Uint8Array,
  contentType: string,
): ReceivedMetrics[] {
  return byContentType(
    body,
    contentType,
    { json: fromJson, protobuf: fromProtobuf },
    malformed,
  );
}
