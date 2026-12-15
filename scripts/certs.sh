#!/bin/bash
set -euo pipefail
umask 077

detect_lan_ip() {
  local iface ip
  iface="$(/sbin/route -n get default 2>/dev/null | /usr/bin/awk '/interface:/{print $2; exit}')" || true
  if [[ -n "${iface:-}" ]]; then
    ip="$(/usr/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
    if [[ -n "$ip" && "$ip" != 127.* && "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  fi
  for iface in en0 en1 en2 en3 en4 en5 en6 en7 en8; do
    ip="$(/usr/sbin/ipconfig getifaddr "$iface" 2>/dev/null || true)"
    if [[ -n "$ip" && "$ip" != 127.* && "$ip" != 169.254.* ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  done
  ip="$(/sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2!="127.0.0.1" && $2 !~ /^169\.254\./ {print $2; exit}')"
  if [[ -n "$ip" ]]; then
    printf '%s\n' "$ip"
    return 0
  fi
  return 1
}

lan="${1:-${ORCA_DECK_LAN:-}}"
if [[ -z "$lan" ]]; then
  lan="$(detect_lan_ip || true)"
fi
[[ -n "$lan" ]] || { echo "未能自动探测局域网 IPv4，用法：scripts/certs.sh <Mac 局域网 IPv4>" >&2; exit 1; }
/sbin/ifconfig | /usr/bin/awk '$1=="inet" && $2!="127.0.0.1"{print $2}' | /usr/bin/grep -Fxq "$lan" || {
  echo "指定 IPv4 ($lan) 未配置在当前 Mac 上" >&2; exit 1;
}
certs="${ORCA_DECK_DIR:-$HOME/.config/orca-deck}/certs"
mkdir -p "$certs"
work="$(mktemp -d "$certs/issue.XXXXXX")"
trap 'rm -rf "$work"' EXIT
if { [[ -f "$certs/ca.crt" ]] && [[ ! -f "$certs/ca.key" && ! -f "$certs/rootCA-key.pem" ]]; } ||
   { [[ ! -f "$certs/ca.crt" ]] && [[ -f "$certs/ca.key" ]]; }; then
  echo "CA 证书与密钥不配套，请从备份恢复" >&2; exit 1
fi
if command -v mkcert >/dev/null && [[ ! -f "$certs/ca.key" ]]; then
  CAROOT="$certs" mkcert -cert-file "$work/server.crt" -key-file "$work/server.key" "$lan"
  cp "$certs/rootCA.pem" "$work/ca.crt"
elif [[ -f "$certs/rootCA-key.pem" ]]; then
  echo "现有根由 mkcert 管理，请使用 mkcert 续签" >&2; exit 1
else
  /usr/bin/printf '%s\n' '[req]' 'distinguished_name=dn' '[dn]' '[ca]' \
    'basicConstraints=critical,CA:TRUE,pathlen:0' 'keyUsage=critical,keyCertSign,cRLSign' \
    'subjectKeyIdentifier=hash' 'authorityKeyIdentifier=keyid:always' > "$work/root.cnf"
  if [[ ! -f "$certs/ca.crt" ]]; then
    /usr/bin/openssl req -new -x509 -newkey rsa:3072 -nodes -days 3650 -sha256 \
      -subj '/CN=ORCA DECK Local Root' -config "$work/root.cnf" -extensions ca \
      -keyout "$work/ca.key" -out "$work/ca.crt"
    mv "$work/ca.key" "$certs/ca.key"
    cp "$work/ca.crt" "$certs/ca.crt"
  fi
  /usr/bin/openssl req -new -newkey rsa:2048 -nodes -sha256 -subj '/CN=ORCA DECK' \
    -keyout "$work/server.key" -out "$work/server.csr"
  /usr/bin/printf '%s\n' 'basicConstraints=critical,CA:FALSE' \
    'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' \
    'subjectKeyIdentifier=hash' 'authorityKeyIdentifier=keyid:always' \
    "subjectAltName=IP:$lan" > "$work/server.ext"
  /usr/bin/openssl x509 -req -in "$work/server.csr" -CA "$certs/ca.crt" -CAkey "$certs/ca.key" \
    -set_serial "0x$(/usr/bin/openssl rand -hex 16)" -days 397 -sha256 -extfile "$work/server.ext" -out "$work/server.crt"
fi
if [[ -f "$work/ca.crt" ]]; then mv "$work/ca.crt" "$certs/ca.crt"; fi
/usr/bin/openssl verify -purpose sslserver -CAfile "$certs/ca.crt" "$work/server.crt"
mv "$work/server.key" "$certs/server.key"
mv "$work/server.crt" "$certs/server.crt"
/usr/bin/openssl x509 -in "$certs/ca.crt" -fingerprint -sha256 -noout
