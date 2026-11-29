// OTLP JSON metric and log exports written as protobuf, the way an
// OpenTelemetry exporter sends them with `http/protobuf`, so the same
// fixture is read both ways. Only the fields the decoders read.

type Json = Record<string, any>;

const varint = (value: bigint) => {
  const out: number[] = [];
  let left = BigInt.asUintN(64, value);
  do {
    const byte = Number(left & 0x7fn);
    left >>= 7n;
    out.push(left > 0n ? byte | 0x80 : byte);
  } while (left > 0n);
  return out;
};
const key = (field: number, wire: number) =>
  varint(BigInt((field << 3) | wire));
const bytes = (field: number, body: number[]) => [
  ...key(field, 2),
  ...varint(BigInt(body.length)),
  ...body,
];
const string = (field: number, value: string) =>
  bytes(field, [...new TextEncoder().encode(value)]);
const fixed64 = (field: number, value: bigint) => {
  const out = key(field, 1);
  let left = BigInt.asUintN(64, value);
  for (let index = 0; index < 8; index++) {
    out.push(Number(left & 0xffn));
    left >>= 8n;
  }
  return out;
};
const double = (field: number, value: number) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return fixed64(field, view.getBigUint64(0));
};
const number = (field: number, value: bigint) => [
  ...key(field, 0),
  ...varint(value),
];

function anyValue(value: Json): number[] {
  if (value.stringValue !== undefined) return string(1, value.stringValue);
  if (value.boolValue !== undefined)
    return number(2, value.boolValue ? 1n : 0n);
  if (value.intValue !== undefined) return number(3, BigInt(value.intValue));
  if (value.doubleValue !== undefined)
    return double(4, Number(value.doubleValue));
  return [];
}

const attributes = (field: number, list: Json[] = []) =>
  list.flatMap((pair) =>
    bytes(field, [...string(1, pair.key), ...bytes(2, anyValue(pair.value))]),
  );

const resource = (value: Json | undefined) =>
  value ? bytes(1, attributes(1, value.attributes)) : [];

const temporality = (value: unknown) =>
  value === "AGGREGATION_TEMPORALITY_DELTA" || Number(value) === 1
    ? 1n
    : value === "AGGREGATION_TEMPORALITY_CUMULATIVE" || Number(value) === 2
      ? 2n
      : 0n;

function point(value: Json) {
  return [
    ...(value.startTimeUnixNano !== undefined
      ? fixed64(2, BigInt(value.startTimeUnixNano))
      : []),
    ...(value.timeUnixNano !== undefined
      ? fixed64(3, BigInt(value.timeUnixNano))
      : []),
    ...(value.asDouble !== undefined ? double(4, Number(value.asDouble)) : []),
    ...(value.asInt !== undefined ? fixed64(6, BigInt(value.asInt)) : []),
    ...attributes(7, value.attributes),
  ];
}

function metric(value: Json) {
  const points = (list: Json[] = []) => list.flatMap((p) => bytes(1, point(p)));
  const data = value.sum
    ? bytes(7, [
        ...points(value.sum.dataPoints),
        ...number(2, temporality(value.sum.aggregationTemporality)),
        ...number(3, value.sum.isMonotonic ? 1n : 0n),
      ])
    : value.gauge
      ? bytes(5, points(value.gauge.dataPoints))
      : [];
  return [...string(1, value.name), ...string(3, value.unit ?? ""), ...data];
}

export function metricsProtobuf(body: Json) {
  return Uint8Array.from(
    (body.resourceMetrics as Json[]).flatMap((rm) =>
      bytes(1, [
        ...resource(rm.resource),
        ...(rm.scopeMetrics as Json[]).flatMap((scope) =>
          bytes(
            2,
            (scope.metrics as Json[]).flatMap((m) => bytes(2, metric(m))),
          ),
        ),
      ]),
    ),
  );
}

function record(value: Json) {
  return [
    ...(value.timeUnixNano !== undefined
      ? fixed64(1, BigInt(value.timeUnixNano))
      : []),
    ...(value.body ? bytes(5, anyValue(value.body)) : []),
    ...attributes(6, value.attributes),
    ...(value.observedTimeUnixNano !== undefined
      ? fixed64(11, BigInt(value.observedTimeUnixNano))
      : []),
    ...(value.eventName ? string(12, value.eventName) : []),
  ];
}

export function logsProtobuf(body: Json) {
  return Uint8Array.from(
    (body.resourceLogs as Json[]).flatMap((rl) =>
      bytes(1, [
        ...resource(rl.resource),
        ...(rl.scopeLogs as Json[]).flatMap((scope) =>
          bytes(
            2,
            (scope.logRecords as Json[]).flatMap((r) => bytes(2, record(r))),
          ),
        ),
      ]),
    ),
  );
}
