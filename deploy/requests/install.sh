#!/bin/bash
# Запуск от root из распакованного коммита GitHub.
set -Eeuo pipefail
umask 077
patch_dir=$(cd "$(dirname "$0")" && pwd)
deploy=/usr/local/sbin/b24-deploy
site=$(readlink -e /etc/nginx/sites-enabled/tg-b24-bridge.conf)
work=$(mktemp -d)
timer_active=0
deploy_changed=0
site_changed=0

replace_file() {
  local source=$1 target=$2 tmp
  tmp=$(mktemp -- "${target}.XXXXXX") || return 1
  if cp --preserve=mode,ownership -- "$source" "$tmp" && mv -fT -- "$tmp" "$target"; then
    return 0
  fi
  rm -f -- "$tmp"
  return 1
}

finish() {
  local rc=$? restore_failed=0
  trap - EXIT
  set +e
  if ((rc != 0)); then
    if ((deploy_changed)); then replace_file "$work/original/b24-deploy" "$deploy" || restore_failed=1; fi
    if ((site_changed)); then
      replace_file "$work/original/tg-b24-bridge.conf" "$site" && nginx -t && systemctl reload nginx || restore_failed=1
    fi
  fi
  if ((restore_failed)); then
    echo "Проверьте восстановление конфигурации. Исходные файлы: $work/original" >&2
    exit 1
  fi
  rm -rf -- "$work"
  if ((timer_active)); then systemctl start b24-deploy.timer || exit 1; fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

# Таймер может прямо сейчас тестировать коммит или возвращать предыдущий релиз.
exec 9>/run/lock/b24-requests-install.lock
flock -x 9
if systemctl is-active --quiet b24-deploy.timer; then
  timer_active=1
  systemctl stop b24-deploy.timer
fi
while true; do
  case "$(systemctl show -p ActiveState --value b24-deploy.service)" in
    inactive|failed) break ;;
    activating|active|deactivating|reloading) sleep 1 ;;
    *) echo "Не удалось определить состояние b24-deploy.service" >&2; exit 1 ;;
  esac
done

mkdir "$work/original" "$work/candidate"
cp -p -- "$deploy" "$work/original/b24-deploy"
cp -p -- "$site" "$work/original/tg-b24-bridge.conf"
cd "$work/candidate"
for name in b24-deploy tg-b24-bridge.conf; do
  cp -p -- "$work/original/$name" "$name"
  patchfile="$patch_dir/$name.patch"
  if git apply --no-index --reverse --check "$patchfile" 2>/dev/null; then continue; fi
  git apply --no-index "$patchfile"
  chmod --reference="$work/original/$name" "$name"
done
bash -n b24-deploy

if ! cmp -s tg-b24-bridge.conf "$site"; then
  site_changed=1
  replace_file tg-b24-bridge.conf "$site"
fi
nginx -t
if ((site_changed)); then systemctl reload nginx; fi
if ! cmp -s b24-deploy "$deploy"; then
  deploy_changed=1
  replace_file b24-deploy "$deploy"
fi
