// Upstream's own tests are upstream's and run as upstream behaves: the
// fork's wait for a busy account is off for them, so a refusal is asked again
// after 1s and 2s and goes back as a 429, as ZCode's own client does. The
// fork's own tests (busy-wait.test.mjs) turn it on for themselves. Loaded
// before every test file by bunfig.toml.
process.env.ZCODE_BUSY_WAIT = "off"
