export const turnError = {
  disconnected:
    "The model connection dropped. Check your network, then send “Continue” once reconnected.",
  connection:
    "Could not communicate with the service. Check your network and the service status before trying again.",
  agentDisconnected:
    "Lost the connection to the agent. Reopen the task and check progress before continuing.",
  sendFailed: "Could not send the request. Check that the agent is available and try again.",
  timeout: "The response timed out. Check task progress before trying again.",
  rateLimit: "Too many requests. Wait a moment and try again.",
  quota: "Usage limit reached. Check when your quota resets or switch accounts.",
  auth: "Authentication failed. Sign in to the agent again or check your API key.",
  permission: "Access denied. Check your permissions before trying again.",
  context: "The conversation is too long for this model. Shorten your input or start a new chat.",
  model: "This model is unavailable. Refresh the model list or choose another model and try again.",
  unavailable: "The service is temporarily unavailable. Try again later.",
  internal:
    "The agent reported an internal error without further details. Check task progress before trying again.",
  noReason:
    "Execution stopped without a reason from the agent. Check task progress before trying again.",
  readFailed: "Could not read the entire response. Reload the task to check what was completed.",
  other:
    "The request ran into a problem. Review the details below and check task progress before continuing.",
};
