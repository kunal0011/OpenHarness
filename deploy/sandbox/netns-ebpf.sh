#!/usr/bin/env bash
# Zero-Trust Sandbox Network Namespace & cgroup v2 eBPF Egress Isolation
#
# Creates an isolated Linux network namespace with default-deny egress using
# nftables (with iptables/ip6tables fallback) and cgroup v2 egress filtering.
# Blocks RFC1918, cloud metadata (169.254.169.254 & 169.254.0.0/16), and loopback
# bypasses while permitting outbound TCP solely to the host EgressProxy tuple.

set -euo pipefail

ACTION="setup"
SANDBOX_NETNS="${SANDBOX_NETNS:-harness-sbx}"
EGRESS_PROXY_HOST="${EGRESS_PROXY_HOST:-10.200.0.1}"
EGRESS_PROXY_PORT="${EGRESS_PROXY_PORT:-18790}"
SANDBOX_VETH_HOST="${SANDBOX_VETH_HOST:-veth-hsbx-h}"
SANDBOX_VETH_NS="${SANDBOX_VETH_NS:-veth-hsbx-n}"
SANDBOX_NET_CIDR="${SANDBOX_NET_CIDR:-10.200.0.2/30}"
HOST_VETH_CIDR="${HOST_VETH_CIDR:-10.200.0.1/30}"
SANDBOX_CGROUP="${SANDBOX_CGROUP:-/sys/fs/cgroup/harness-sandbox.slice}"
EBPF_EGRESS_OBJ="${EBPF_EGRESS_OBJ:-}"

usage() {
  cat <<'EOF'
Usage: netns-ebpf.sh <setup|teardown|exec> [options] [-- command...]

Options:
  --ns <name>           Network namespace name (default: harness-sbx)
  --proxy-host <ip>     Host EgressProxy IP reachable from netns (default: 10.200.0.1)
  --proxy-port <port>   Host EgressProxy TCP port (default: 18790)
  --cgroup <path>       cgroup v2 path for egress restriction (default: /sys/fs/cgroup/harness-sandbox.slice)
  --ebpf-obj <path>     Optional compiled eBPF cgroup_skb/egress ELF object for bpftool
  -h, --help            Show this help message
EOF
}

EXEC_CMD=()
if [[ $# -gt 0 && "$1" != -* ]]; then
  ACTION="$1"
  shift
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ns)
      SANDBOX_NETNS="$2"
      shift 2
      ;;
    --proxy-host)
      EGRESS_PROXY_HOST="$2"
      shift 2
      ;;
    --proxy-port)
      EGRESS_PROXY_PORT="$2"
      shift 2
      ;;
    --cgroup)
      SANDBOX_CGROUP="$2"
      shift 2
      ;;
    --ebpf-obj)
      EBPF_EGRESS_OBJ="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      EXEC_CMD=("$@")
      break
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Error: netns-ebpf.sh must run as root (CAP_NET_ADMIN / CAP_SYS_ADMIN)." >&2
    exit 1
  fi
}

validate_inputs() {
  if ! [[ "${EGRESS_PROXY_PORT}" =~ ^[0-9]+$ ]] || (( EGRESS_PROXY_PORT < 1 || EGRESS_PROXY_PORT > 65535 )); then
    echo "Error: invalid --proxy-port '${EGRESS_PROXY_PORT}'" >&2
    exit 2
  fi
  if [[ -z "${SANDBOX_NETNS}" || -z "${EGRESS_PROXY_HOST}" ]]; then
    echo "Error: --ns and --proxy-host must be non-empty" >&2
    exit 2
  fi
}

configure_nftables_in_netns() {
  ip netns exec "${SANDBOX_NETNS}" nft -f - <<EOF
flush ruleset
table inet harness_egress {
  chain output {
    type filter hook output priority 0; policy drop;

    # Allow established/related replies for permitted proxy sessions
    ct state established,related accept

    # Block loopback bypass attempts via non-lo interfaces and external loopback routing
    oifname != "lo" ip daddr 127.0.0.0/8 counter drop
    oifname != "lo" ip6 daddr ::1/128 counter drop

    # Explicitly block cloud instance metadata service & link-local ranges
    ip daddr 169.254.169.254/32 counter drop
    ip daddr 169.254.0.0/16 counter drop
    ip6 daddr fe80::/10 counter drop

    # Permit outbound TCP strictly to the host EgressProxy address:port
    ip daddr ${EGRESS_PROXY_HOST}/32 tcp dport ${EGRESS_PROXY_PORT} ct state new accept

    # Block all other RFC1918 / IPv6 ULA / unspecified ranges
    ip daddr 10.0.0.0/8 counter drop
    ip daddr 172.16.0.0/12 counter drop
    ip daddr 192.168.0.0/16 counter drop
    ip daddr 0.0.0.0/8 counter drop
    ip6 daddr fc00::/7 counter drop

    # Default deny all remaining IPv4/IPv6 egress (including raw DNS/UDP/ICMP)
    counter drop
  }

  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iifname "lo" accept
  }

  chain forward {
    type filter hook forward priority 0; policy drop;
  }
}
EOF
}

configure_iptables_fallback() {
  ip netns exec "${SANDBOX_NETNS}" iptables -F
  ip netns exec "${SANDBOX_NETNS}" iptables -P INPUT DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -P FORWARD DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -P OUTPUT DROP

  ip netns exec "${SANDBOX_NETNS}" iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip netns exec "${SANDBOX_NETNS}" iptables -A INPUT -i lo -j ACCEPT

  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT ! -o lo -d 127.0.0.0/8 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 169.254.169.254/32 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 169.254.0.0/16 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -p tcp -d "${EGRESS_PROXY_HOST}/32" --dport "${EGRESS_PROXY_PORT}" -j ACCEPT
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 10.0.0.0/8 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 172.16.0.0/12 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 192.168.0.0/16 -j DROP
  ip netns exec "${SANDBOX_NETNS}" iptables -A OUTPUT -d 0.0.0.0/8 -j DROP

  if command -v ip6tables >/dev/null 2>&1; then
    ip netns exec "${SANDBOX_NETNS}" ip6tables -F
    ip netns exec "${SANDBOX_NETNS}" ip6tables -P INPUT DROP
    ip netns exec "${SANDBOX_NETNS}" ip6tables -P FORWARD DROP
    ip netns exec "${SANDBOX_NETNS}" ip6tables -P OUTPUT DROP
    ip netns exec "${SANDBOX_NETNS}" ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    ip netns exec "${SANDBOX_NETNS}" ip6tables -A OUTPUT ! -o lo -d ::1/128 -j DROP
    ip netns exec "${SANDBOX_NETNS}" ip6tables -A OUTPUT -d fe80::/10 -j DROP
    ip netns exec "${SANDBOX_NETNS}" ip6tables -A OUTPUT -d fc00::/7 -j DROP
  fi
}

configure_host_veth_guard() {
  # Prevent loopback bypass on the host side of the veth pair.
  if [[ -d "/proc/sys/net/ipv4/conf/${SANDBOX_VETH_HOST}" ]]; then
    sysctl -w "net.ipv4.conf.${SANDBOX_VETH_HOST}.route_localnet=0" >/dev/null
  fi

  if command -v nft >/dev/null 2>&1; then
    nft -f - <<EOF
table inet harness_host_guard
delete table inet harness_host_guard
table inet harness_host_guard {
  chain input {
    type filter hook input priority -10; policy accept;
    iifname "${SANDBOX_VETH_HOST}" ip daddr 127.0.0.0/8 counter drop
    iifname "${SANDBOX_VETH_HOST}" ip daddr 169.254.0.0/16 counter drop
    iifname "${SANDBOX_VETH_HOST}" ip daddr ${EGRESS_PROXY_HOST}/32 tcp dport ${EGRESS_PROXY_PORT} accept
    iifname "${SANDBOX_VETH_HOST}" counter drop
  }
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname "${SANDBOX_VETH_HOST}" counter drop
    oifname "${SANDBOX_VETH_HOST}" counter drop
  }
}
EOF
  fi
}

configure_cgroupv2_egress() {
  if [[ ! -f /sys/fs/cgroup/cgroup.controllers ]]; then
    echo "Warning: cgroup v2 unified hierarchy not mounted at /sys/fs/cgroup; skipping cgroup setup." >&2
    return 0
  fi

  mkdir -p "${SANDBOX_CGROUP}"

  # Attach compiled eBPF cgroup_skb/egress program when provided and bpftool is present.
  if [[ -n "${EBPF_EGRESS_OBJ}" && -f "${EBPF_EGRESS_OBJ}" ]] && command -v bpftool >/dev/null 2>&1; then
    local pin_path="/sys/fs/bpf/harness_egress_${SANDBOX_NETNS}"
    rm -f "${pin_path}"
    bpftool prog load "${EBPF_EGRESS_OBJ}" "${pin_path}" type cgroup/skb
    bpftool cgroup attach "${SANDBOX_CGROUP}" egress pinned "${pin_path}" multi
  elif command -v nft >/dev/null 2>&1; then
    # Enforce cgroup v2 socket-level egress guard on host root table as defense in depth.
    local cgroup_rel="${SANDBOX_CGROUP#/sys/fs/cgroup/}"
    nft -f - <<EOF
table inet harness_cgroup_guard
delete table inet harness_cgroup_guard
table inet harness_cgroup_guard {
  chain egress_cgroup {
    type filter hook output priority -20; policy accept;
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 127.0.0.0/8 counter drop
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 169.254.169.254/32 counter drop
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 169.254.0.0/16 counter drop
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr ${EGRESS_PROXY_HOST}/32 tcp dport ${EGRESS_PROXY_PORT} accept
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 10.0.0.0/8 counter drop
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 172.16.0.0/12 counter drop
    socket cgroupv2 level 1 "${cgroup_rel}" ip daddr 192.168.0.0/16 counter drop
  }
}
EOF
  fi
}

do_setup() {
  require_root
  validate_inputs

  if ! ip netns list | awk '{print $1}' | grep -Fxq "${SANDBOX_NETNS}"; then
    ip netns add "${SANDBOX_NETNS}"
  fi

  ip link delete "${SANDBOX_VETH_HOST}" 2>/dev/null || true
  ip link add "${SANDBOX_VETH_HOST}" type veth peer name "${SANDBOX_VETH_NS}"
  ip link set "${SANDBOX_VETH_NS}" netns "${SANDBOX_NETNS}"

  ip addr flush dev "${SANDBOX_VETH_HOST}" 2>/dev/null || true
  ip addr add "${HOST_VETH_CIDR}" dev "${SANDBOX_VETH_HOST}"
  ip link set "${SANDBOX_VETH_HOST}" up

  ip netns exec "${SANDBOX_NETNS}" ip link set lo up
  ip netns exec "${SANDBOX_NETNS}" ip addr add "${SANDBOX_NET_CIDR}" dev "${SANDBOX_VETH_NS}"
  ip netns exec "${SANDBOX_NETNS}" ip link set "${SANDBOX_VETH_NS}" up
  ip netns exec "${SANDBOX_NETNS}" ip route replace default via "${EGRESS_PROXY_HOST}" dev "${SANDBOX_VETH_NS}"

  if ip netns exec "${SANDBOX_NETNS}" sh -c 'command -v nft >/dev/null 2>&1'; then
    configure_nftables_in_netns
  else
    configure_iptables_fallback
  fi

  configure_host_veth_guard
  configure_cgroupv2_egress

  echo "Zero-trust netns '${SANDBOX_NETNS}' ready (sole egress: ${EGRESS_PROXY_HOST}:${EGRESS_PROXY_PORT})."
}

do_teardown() {
  require_root
  ip link delete "${SANDBOX_VETH_HOST}" 2>/dev/null || true
  if ip netns list | awk '{print $1}' | grep -Fxq "${SANDBOX_NETNS}"; then
    ip netns delete "${SANDBOX_NETNS}"
  fi
  if command -v nft >/dev/null 2>&1; then
    nft delete table inet harness_host_guard 2>/dev/null || true
    nft delete table inet harness_cgroup_guard 2>/dev/null || true
  fi
  rm -f "/sys/fs/bpf/harness_egress_${SANDBOX_NETNS}" 2>/dev/null || true
  if [[ -d "${SANDBOX_CGROUP}" ]]; then
    rmdir "${SANDBOX_CGROUP}" 2>/dev/null || true
  fi
  echo "Torn down netns '${SANDBOX_NETNS}'."
}

do_exec() {
  require_root
  validate_inputs
  if [[ ${#EXEC_CMD[@]} -eq 0 ]]; then
    echo "Error: exec requires '-- <command>'" >&2
    exit 2
  fi
  if [[ -d "${SANDBOX_CGROUP}" && -w "${SANDBOX_CGROUP}/cgroup.procs" ]]; then
    echo "$$" > "${SANDBOX_CGROUP}/cgroup.procs"
  fi
  export HTTP_PROXY="http://${EGRESS_PROXY_HOST}:${EGRESS_PROXY_PORT}"
  export HTTPS_PROXY="http://${EGRESS_PROXY_HOST}:${EGRESS_PROXY_PORT}"
  export NO_PROXY=""
  exec ip netns exec "${SANDBOX_NETNS}" "${EXEC_CMD[@]}"
}

case "${ACTION}" in
  setup)
    do_setup
    ;;
  teardown)
    do_teardown
    ;;
  exec)
    do_exec
    ;;
  *)
    echo "Unknown action: ${ACTION}" >&2
    usage >&2
    exit 2
    ;;
esac
