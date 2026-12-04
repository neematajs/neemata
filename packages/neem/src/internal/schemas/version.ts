// Raised with the manifest's shape, and with the protocol between the host and
// the worker and runner entries: those are bundled into the output, so output
// built for another protocol must be rebuilt rather than started. Patch
// messages are exempt: patches come from the development build that also
// wrote the output they apply to.
export const NEEM_MANIFEST_SCHEMA_VERSION = 6
