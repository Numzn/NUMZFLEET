#!/bin/sh
# Renders conf/traccar.xml.template into a real config file with secrets
# substituted in (telemetry shared secret, native SMTP mailer credentials),
# then starts Traccar. Exists because the traccar/traccar Docker image does
# not translate TRACCAR_*-prefixed env vars into config overrides (its
# entrypoint is a bare `java -jar`), so secrets can't be injected the way
# docker-compose.prod.yml's TRACCAR_EVENT_FORWARD_HEADER comment used to
# assume. See backend/conf/traccar.xml.template for the background, and
# docs/architecture/vehicle-state-engine.md for how this was diagnosed.
set -eu

: "${TELEMETRY_INGEST_SECRET:?TELEMETRY_INGEST_SECRET must be set for Traccar to authenticate its telemetry webhook to fuel-api}"
: "${TRACCAR_MAIL_SMTP_USERNAME:?TRACCAR_MAIL_SMTP_USERNAME must be set for Traccar's native SMTP mailer (separate from fuel-api's own EMAIL_* vars)}"
: "${TRACCAR_MAIL_SMTP_PASSWORD:?TRACCAR_MAIL_SMTP_PASSWORD must be set for Traccar's native SMTP mailer (separate from fuel-api's own EMAIL_* vars)}"

HEADER_VALUE="x-telemetry-secret: ${TELEMETRY_INGEST_SECRET}"

sed \
  -e "s|__EVENT_FORWARD_HEADER__|${HEADER_VALUE}|" \
  -e "s|__MAIL_SMTP_USERNAME__|${TRACCAR_MAIL_SMTP_USERNAME}|" \
  -e "s|__MAIL_SMTP_PASSWORD__|${TRACCAR_MAIL_SMTP_PASSWORD}|" \
  /opt/traccar/conf/traccar.xml.template > /opt/traccar/conf/traccar.xml.generated

# Google sign-in. Off unless BOTH values are set, so nothing changes without them.
# The three Google addresses are written out on purpose: with openid.issuerUrl Traccar looks them up
# while serving requests, and a failed lookup makes /api/server (and so the whole app) return 500.
# allowRegistration=false: only accounts that already exist can sign in.
# Register this redirect URI with Google: <PUBLIC_APP_URL>/api/session/openid/callback
if [ -n "${GOOGLE_OIDC_CLIENT_ID:-}" ] && [ -n "${GOOGLE_OIDC_CLIENT_SECRET:-}" ]; then
  sed -i '/<\/properties>/d' /opt/traccar/conf/traccar.xml.generated
  cat >> /opt/traccar/conf/traccar.xml.generated <<EOF
    <entry key='web.url'>${PUBLIC_APP_URL:-https://fleet.numz.site}</entry>
    <entry key='openid.clientId'>${GOOGLE_OIDC_CLIENT_ID}</entry>
    <entry key='openid.clientSecret'>${GOOGLE_OIDC_CLIENT_SECRET}</entry>
    <entry key='openid.authUrl'>https://accounts.google.com/o/oauth2/v2/auth</entry>
    <entry key='openid.tokenUrl'>https://oauth2.googleapis.com/token</entry>
    <entry key='openid.userInfoUrl'>https://openidconnect.googleapis.com/v1/userinfo</entry>
    <entry key='openid.allowRegistration'>false</entry>
</properties>
EOF
fi

# -Djava.net.preferIPv4Stack=true: this Docker network has no real IPv6
# egress, but DNS still returns AAAA records for smtp.gmail.com (and likely
# other external hosts) — without this, the JVM's resolver picks the
# unreachable IPv6 address and jakarta.mail fails with UnknownHostException
# even though the host resolves and the IPv4 address is directly reachable.
# Confirmed via direct testing 2026-09-01, not assumed.
exec /opt/traccar/jre/bin/java -Djava.net.preferIPv4Stack=true -jar tracker-server.jar conf/traccar.xml.generated
