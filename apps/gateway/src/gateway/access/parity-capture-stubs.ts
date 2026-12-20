/**
 * The stand-ins the captured parity pin mocks in, in a module with no
 * imports, so a mock factory can read them without loading the code it
 * stands in for.
 */

export const PARITY_ALLOWANCE = "parity: the call reached the allowance";

export const PARITY_VENDOR_TOOLS = [
  { name: "vendor_probe", description: "A vendor tool.", inputSchema: { type: "object", properties: {} } },
];
