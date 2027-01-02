// Loaded with `pi -e` to route one Pi run through the logger. The command the
// logger prints sets the variable, so no user settings are edited.
export default function agentRequestLogger(pi) {
  const setup = process.env.AGENT_REQUEST_LOGGER_PI;
  if (!setup) return;
  const { provider, ...config } = JSON.parse(setup);
  pi.registerProvider(provider, config);
}
