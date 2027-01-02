#!/bin/sh
# Controlla le copie notturne di Connect fatte da backup.sh: legge soltanto, non cancella e non modifica niente.
# Esce con 1 se l'ultima copia ha più di 26 ore, se restano copie oltre le ultime CONNECT_BACKUP_KEEP (default 2),
# se ci sono altri file nella cartella (copie interrotte o a mano) o se la cartella manca.
# Lo lancia .github/workflows/backup-check.yml, indipendente dal timer connect-backup e dal deploy.
# L'uscita finisce in un log pubblico: solo conteggi, mai nomi di file o percorsi.
set -eu

BACKUP_DIR="${CONNECT_BACKUP_DIR:-/srv/connect/backups}"
KEEP="${CONNECT_BACKUP_KEEP:-2}"

failed=0
problem() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::error title=Copie di Connect::$1"; else echo "PROBLEMA: $1"; fi
  failed=1
}

if [ ! -d "$BACKUP_DIR" ] || [ ! -r "$BACKUP_DIR" ] || [ ! -x "$BACKUP_DIR" ]; then
  problem "la cartella delle copie manca o non è leggibile"
  exit 1
fi

dumps=0
others=0
for file in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]*; do
  [ -e "$file" ] || [ -L "$file" ] || continue
  case "${file##*/}" in
    connect-*.dump) dumps=$((dumps + 1)) ;;
    # Un archivio dei profili vale solo insieme al suo dump: la rotazione toglie i due insieme.
    connect-*-profiles.tar.gz) [ -f "${file%-profiles.tar.gz}.dump" ] || others=$((others + 1)) ;;
    # Un .part toccato da meno di un'ora è una copia in corso.
    *.part) [ -n "$(find "$file" -mmin -60)" ] || others=$((others + 1)) ;;
    *) others=$((others + 1)) ;;
  esac
done

# 1560 minuti = 26 ore, lo stesso limite di deploy.sh.
[ -n "$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'connect-*.dump' -size +0 -mmin -1560)" ] ||
  problem "nessuna copia nelle ultime 26 ore: controllare connect-backup.timer"
[ "$dumps" -le "$KEEP" ] || problem "restano $dumps copie del database, al massimo $KEEP"
[ "$others" -eq 0 ] || problem "restano $others file oltre le copie (copie interrotte o aggiunte a mano)"

[ "$failed" = 0 ] || exit 1
echo "Copie in ordine: $dumps, l'ultima ha meno di 26 ore."
