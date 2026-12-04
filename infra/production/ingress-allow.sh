#!/bin/sh
# Scrive le righe "allow" dell'ingresso da INGRESS_TRUSTED_CIDR: uno o più IP/CIDR separati da virgola.
# Eseguito dall'entrypoint di nginx prima dell'avvio; un valore mancante o non valido ferma il container.
set -eu
out=/etc/nginx/ingress-allow.conf
[ -n "${INGRESS_TRUSTED_CIDR:-}" ] || { echo "INGRESS_TRUSTED_CIDR mancante" >&2; exit 1; }
: > "$out"
for cidr in $(printf %s "$INGRESS_TRUSTED_CIDR" | tr ',' ' '); do
  case "$cidr" in 0.0.0.0/0|::/0) echo "INGRESS_TRUSTED_CIDR troppo aperto: $cidr" >&2; exit 1;; esac
  printf %s "$cidr" | grep -Eq '^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$' || { echo "INGRESS_TRUSTED_CIDR non valido: $cidr" >&2; exit 1; }
  echo "allow $cidr;" >> "$out"
done
[ -s "$out" ] || { echo "INGRESS_TRUSTED_CIDR vuoto" >&2; exit 1; }
