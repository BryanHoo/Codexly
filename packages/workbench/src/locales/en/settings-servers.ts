export const servers = {
  group: "LAN servers",
  description:
    "Enable LAN access under Web access on the other device, then pair using its address and access key. Only servers you add directly appear here.",
  add: "Add server",
  edit: "Edit server",
  name: "Name",
  nameHint: "For example, Office Mac",
  address: "LAN address",
  addressHint: "For example, http://192.168.1.10:3210",
  code: "Access key",
  codeHint: "Leave blank to keep pairing. Required for a new address.",
  trust: "Connect only to trusted devices on your LAN. HTTP traffic is unencrypted.",
  pair: "Pair and add",
  repair: "Pair again",
  disconnect: "Disconnect",
  reconnect: "Reconnect",
  up: "Move {{name}} up",
  down: "Move {{name}} down",
  editName: "Edit {{name}}",
  remove: "Remove {{name}}",
  confirm: "Confirm removal",
  removeHint:
    "Removing “{{name}}” disconnects it from this device. Its projects and running tasks will continue unaffected.",
  loadError: "Could not load the server list.",
  errors: {
    INVALID_REQUEST:
      "Enter a name, LAN IPv4 address and port. Enter the access key again if you changed the address.",
    CONNECTION_CONFLICT: "Another window changed the server list. Review it and try again.",
    CONNECTION_DUPLICATE: "This server is already listed. Edit the existing connection.",
    CONNECTION_SELF: "This address belongs to the current device.",
    CONNECTION_IDENTITY_CHANGED:
      "This address belongs to a different server. Check the address or add a new server.",
    CONNECTION_NOT_LAN:
      "No compatible LAN service at this address. Check Web access and the version on the other device.",
    CONNECTION_UNAVAILABLE: "Cannot reach the server. Check its address and LAN access settings.",
    PAIRING_FAILED: "Pairing failed. Check the access key.",
    PAIRING_RATE_LIMITED: "Too many attempts. Try again later.",
    save: "Could not confirm the change. Check the server list and try again.",
  },
} as const;
