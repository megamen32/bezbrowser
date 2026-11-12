// ws can find incompatible native addons in an ancestor's node_modules.
// Use its bundled JavaScript implementation independently of the host setup.
process.env.WS_NO_BUFFER_UTIL = '1';
process.env.WS_NO_UTF_8_VALIDATE = '1';
