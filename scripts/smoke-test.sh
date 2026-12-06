#!/bin/sh
# End-to-end smoke test for Inkvault 墨庫 against a LOCAL dev server
# (ported from d1-driver's scripts/smoke-test.sh; drive API now lives under /api/drive, and
# everything needs the same ADMIN_USERNAME / ADMIN_PASSWORD).
#
#   npm run build && npm run db:migrate:local && npx vite preview --port 8788
#   ADMIN_PASSWORD=<from .dev.vars> sh scripts/smoke-test.sh
#
# Start from an empty local database (npm run db:reset:local): byte counts below assume it.
set -u
B=${B:-http://127.0.0.1:8788}
U=${ADMIN_USERNAME:?set ADMIN_USERNAME (no default)}
P=${ADMIN_PASSWORD:-change-me}
A="-u $U:$P"
T=${TMPDIR:-/tmp}/inkvault-smoke.$$
mkdir -p "$T"
JAR="$T/cookies"
PASS=0; FAIL=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected [$2] got [$3])"; fi
}
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
J='content-type: application/json'

# 0. auth: one username/password everywhere
check "API without credentials -> 401" 401 "$(code "$B/api/drive/list?path=/")"
check "WebDAV without credentials -> 401" 401 "$(code -X PROPFIND "$B/dav/")"
check "WebDAV wrong password -> 401" 401 "$(code -X PROPFIND -u "$U:wrong-$P" "$B/dav/")"
C=$(code -c "$JAR" -X POST "$B/api/auth/login" -H "$J" -d "{\"username\":\"$U\",\"password\":\"$P\"}")
check "web login (session cookie)" 200 "$C"
check "session cookie works for drive API" 200 "$(code -b "$JAR" "$B/api/drive/usage")"
check "session cookie works for notes API" 200 "$(code -b "$JAR" "$B/api/notes")"
check "Basic works for WebDAV" 207 "$(code -X PROPFIND $A -H 'Depth: 0' "$B/dav/")"

# 1. root listing
R=$(curl -s $A "$B/api/drive/list?path=/")
echo "$R" | grep -q '"path":"/"' && check "list root" ok ok || check "list root" ok "bad:$R"

# 2. mkdir
check "mkdir /photos" 200 "$(code $A -X POST "$B/api/drive/mkdir" -H "$J" -d '{"path":"/photos"}')"
check "mkdir /docs" 200 "$(code $A -X POST "$B/api/drive/mkdir" -H "$J" -d '{"path":"/docs"}')"
check "mkdir nested /docs/notes" 200 "$(code $A -X POST "$B/api/drive/mkdir" -H "$J" -d '{"path":"/docs/notes"}')"
check "mkdir missing parent -> 409" 409 "$(code $A -X POST "$B/api/drive/mkdir" -H "$J" -d '{"path":"/nonexistent-parent/kid"}')"
check "duplicate mkdir -> 409" 409 "$(code $A -X POST "$B/api/drive/mkdir" -H "$J" -d '{"path":"/photos"}')"

# 3. chunked upload of a 3 MiB random file in 512 KiB pieces (6 pieces)
head -c 3145728 /dev/urandom > "$T/test.bin"
INIT=$(curl -s $A -X POST "$B/api/drive/upload-init" -H "$J" -d '{"path":"/photos/big-test.bin","size":3145728,"mime":"application/octet-stream"}')
ID=$(echo "$INIT" | sed 's/.*"id":\([0-9]*\).*/\1/')
check "upload-init returns id" 1 "$(test "$ID" != "$INIT" && echo 1 || echo 0)"
L=$(curl -s $A "$B/api/drive/list?path=/photos")
echo "$L" | grep -q 'big-test.bin' && check "staged upload hidden until finished" hidden visible || check "staged upload hidden until finished" hidden hidden
SEQ=0
while [ $SEQ -lt 6 ]; do
  dd if="$T/test.bin" bs=524288 skip=$SEQ count=1 of="$T/piece.bin" status=none
  C=$(code $A -X POST "$B/api/drive/upload-piece?id=$ID&seq=$SEQ" --data-binary @"$T/piece.bin")
  [ "$C" = "200" ] || { echo "piece $SEQ failed ($C)"; break; }
  SEQ=$((SEQ+1))
done
check "uploaded 6 pieces" 6 "$SEQ"
check "upload-finish" 200 "$(code $A -X POST "$B/api/drive/upload-finish" -H "$J" -d "{\"id\":$ID,\"size\":3145728}")"

# 4. download and verify byte-for-byte
curl -s $A "$B/api/drive/download?path=%2Fphotos%2Fbig-test.bin" -o "$T/dl.bin"
cmp -s "$T/test.bin" "$T/dl.bin" && check "download matches original" same same || check "download matches original" same different
# 4a. byte range across a chunk boundary
curl -s $A -H 'Range: bytes=524280-524295' "$B/api/drive/download?path=%2Fphotos%2Fbig-test.bin" -o "$T/range.bin"
dd if="$T/test.bin" bs=1 skip=524280 count=16 of="$T/range-exp.bin" status=none
cmp -s "$T/range.bin" "$T/range-exp.bin" && check "Range read across chunk boundary" same same || check "Range read across chunk boundary" same different

# 4b. real browser path: 4 MiB pieces (5 MiB file = 4 MiB + 1 MiB), out of order
head -c 5242880 /dev/urandom > "$T/test5.bin"
INIT=$(curl -s $A -X POST "$B/api/drive/upload-init" -H "$J" -d '{"path":"/photos/five.bin","size":5242880,"mime":"application/octet-stream"}')
ID5=$(echo "$INIT" | sed 's/.*"id":\([0-9]*\).*/\1/')
dd if="$T/test5.bin" bs=4194304 skip=1 count=1 of="$T/p1.bin" status=none
dd if="$T/test5.bin" bs=4194304 skip=0 count=1 of="$T/p0.bin" status=none
check "4MiB-piece upload seq=1" 200 "$(code $A -X POST "$B/api/drive/upload-piece?id=$ID5&seq=1" --data-binary @"$T/p1.bin")"
check "4MiB-piece upload seq=0" 200 "$(code $A -X POST "$B/api/drive/upload-piece?id=$ID5&seq=0" --data-binary @"$T/p0.bin")"
check "4MiB-piece finish" 200 "$(code $A -X POST "$B/api/drive/upload-finish" -H "$J" -d "{\"id\":$ID5,\"size\":5242880}")"
curl -s $A "$B/api/drive/download?path=%2Fphotos%2Ffive.bin" -o "$T/dl5.bin"
cmp -s "$T/test5.bin" "$T/dl5.bin" && check "4MiB-piece download matches" same same || check "4MiB-piece download matches" same different
check "cleanup five.bin" 200 "$(code $A -X POST "$B/api/drive/delete" -H "$J" -d '{"path":"/photos/five.bin"}')"

# 4c. > max size (50 MB default) rejected at init
check "upload-init >50MB -> 413" 413 "$(code $A -X POST "$B/api/drive/upload-init" -H "$J" -d '{"path":"/photos/huge.bin","size":52428801}')"

# 4d. WebDAV extras: LOCK/UNLOCK, PROPPATCH, OPTIONS
check "WebDAV OPTIONS" 200 "$(code $A -X OPTIONS "$B/dav/")"
check "WebDAV LOCK (creates empty file)" 201 "$(code $A -X LOCK "$B/dav/lock-test.txt" -H 'Timeout: Second-60' -d '<lockinfo/>')"
check "WebDAV UNLOCK" 204 "$(code $A -X UNLOCK "$B/dav/lock-test.txt" -H 'Lock-Token: <opaquelocktoken:x>')"
check "WebDAV PROPPATCH" 207 "$(code $A -X PROPPATCH "$B/dav/lock-test.txt" -d '<propertyupdate/>')"
check "WebDAV cleanup lock-test" 204 "$(code $A -X DELETE "$B/dav/lock-test.txt")"

# 5. small file via single PUT through WebDAV
echo "hello from webdav" > "$T/hello.txt"
check "webdav PUT hello.txt (201)" 201 "$(code $A -T "$T/hello.txt" "$B/dav/docs/hello.txt")"
check "webdav GET content roundtrip" "hello from webdav" "$(curl -s $A "$B/dav/docs/hello.txt")"

# 6. PROPFIND root depth 1
PF=$(curl -s $A -X PROPFIND -H "Depth: 1" "$B/dav/")
echo "$PF" | grep -q 'multistatus' && check "PROPFIND multistatus" ok ok || check "PROPFIND multistatus" ok "no-multistatus"
echo "$PF" | grep -q '/dav/photos/' && check "PROPFIND lists photos/" ok ok || check "PROPFIND lists photos/" ok missing

# 7. MKCOL via dav
check "MKCOL /music" 201 "$(code $A -X MKCOL "$B/dav/music")"
check "MKCOL duplicate -> 405" 405 "$(code $A -X MKCOL "$B/dav/music")"

# 8. MOVE (rename) — target is new → 201
check "MOVE rename -> 201 (new)" 201 "$(code $A -X MOVE -H "Destination: $B/dav/docs/greet.txt" "$B/dav/docs/hello.txt")"
check "moved file readable" "hello from webdav" "$(curl -s $A "$B/dav/docs/greet.txt")"

# 9. COPY file into another folder
check "COPY file" 201 "$(code $A -X COPY -H "Destination: $B/dav/photos/hello-copy.txt" "$B/dav/docs/greet.txt")"

# 10. COPY whole folder recursively
check "COPY folder recursive" 201 "$(code $A -X COPY -H "Destination: $B/dav/docs-backup" "$B/dav/docs")"
L=$(curl -s $A "$B/api/drive/list?path=/docs-backup")
echo "$L" | grep -q 'greet.txt' && check "copied folder contents" ok ok || check "copied folder contents" ok "missing:$L"

# 11. MOVE folder — new target → 201
check "MOVE folder -> 201 (new)" 201 "$(code $A -X MOVE -H "Destination: $B/dav/archive" "$B/dav/docs-backup")"

# 12. DELETE folder recursive
check "DELETE folder" 204 "$(code $A -X DELETE "$B/dav/archive")"
check "deleted folder gone" 404 "$(code $A "$B/api/drive/list?path=/archive")"

# 13. usage endpoint (3 MiB file + two 18-byte text files)
UG=$(curl -s $A "$B/api/drive/usage")
echo "$UG" | grep -q '"bytes":3145764' && check "usage bytes exact" ok ok || check "usage bytes exact" ok "got:$UG"

# 14. overwrite via PUT (should be 204)
echo "v2 content" > "$T/v2.txt"
check "PUT overwrite -> 204" 204 "$(code $A -T "$T/v2.txt" "$B/dav/docs/greet.txt")"
check "overwritten content" "v2 content" "$(curl -s $A "$B/dav/docs/greet.txt")"

# 15. Overwrite:F precondition
check "COPY Overwrite:F -> 412" 412 "$(code $A -X COPY -H "Destination: $B/dav/docs/greet.txt" -H "Overwrite: F" "$B/dav/photos/hello-copy.txt")"

# 16. PROPFIND depth 0
PF=$(curl -s $A -X PROPFIND -H "Depth: 0" "$B/dav/photos/big-test.bin")
echo "$PF" | grep -q '<D:getcontentlength>3145728</D:getcontentlength>' && check "PROPFIND size prop" ok ok || check "PROPFIND size prop" ok bad

# 17. HEAD request
H=$(curl -s -I $A "$B/api/drive/download?path=%2Fphotos%2Fbig-test.bin" | tr -d '\r' | grep -i "^content-length" | awk '{print $2}')
check "HEAD content-length" 3145728 "$H"

# 18. notes ↔ drive: attachment flow (session cookie, like the editor)
NOTE=$(curl -s -b "$JAR" -X POST "$B/api/notes" -H "$J" -d '{"title":"煙霧測試","content":""}')
NID=$(echo "$NOTE" | sed 's/.*"note":{"id":"\([^"]*\)".*/\1/')
printf 'PNGDATA-1234567' > "$T/pic.png"
INIT=$(curl -s -b "$JAR" -X POST "$B/api/drive/attach-init" -H "$J" -d "{\"note_id\":\"$NID\",\"name\":\"pic.png\",\"size\":15,\"mime\":\"image/png\"}")
AID=$(echo "$INIT" | sed 's/.*"id":\([0-9]*\).*/\1/')
echo "$INIT" | grep -q '"path":"/筆記附件/' && check "attach-init targets /筆記附件/" ok ok || check "attach-init targets /筆記附件/" ok "bad:$INIT"
check "attachment piece" 200 "$(code -b "$JAR" -X POST "$B/api/drive/upload-piece?id=$AID&seq=0" --data-binary @"$T/pic.png")"
FIN=$(curl -s -b "$JAR" -X POST "$B/api/drive/upload-finish" -H "$J" -d "{\"id\":$AID,\"size\":15}")
URL=$(echo "$FIN" | sed 's/.*"url":"\([^"]*\)".*/\1/')
APATH=$(echo "$FIN" | sed 's/.*"path":"\([^"]*\)".*/\1/')
UID_=$(echo "$URL" | sed 's#/api/drive/file/\([0-9a-f]*\)/.*#\1#')
check "attachment served by stable URL" "PNGDATA-1234567" "$(curl -s -b "$JAR" "$B$URL")"
check "attachment private without session" 401 "$(code "$B$URL")"
check "note embeds attachment (save)" 200 "$(code -b "$JAR" -X PATCH "$B/api/notes/$NID" -H "$J" -d "{\"content\":\"![pic]($URL)\",\"base_version\":1}")"
NODE=$(curl -s -b "$JAR" "$B/api/drive/node/$UID_")
echo "$NODE" | grep -q "\"refs\":1" && check "drive shows note reference" ok ok || check "drive shows note reference" ok "bad:$NODE"
check "delete referenced file refused (423)" 423 "$(code -b "$JAR" -X POST "$B/api/drive/delete" -H "$J" -d "{\"path\":\"$APATH\"}")"
check "rename attachment in drive" 200 "$(code -b "$JAR" -X POST "$B/api/drive/move" -H "$J" -d "{\"from\":\"$APATH\",\"to\":\"/renamed-pic.png\"}")"
check "note link survives rename" "PNGDATA-1234567" "$(curl -s -b "$JAR" "$B$URL")"
# 18b. public share renders the attachment
SH=$(curl -s -b "$JAR" -X POST "$B/api/shares" -H "$J" -d "{\"note_id\":\"$NID\"}")
SLUG=$(echo "$SH" | sed 's/.*"slug":"\([^"]*\)".*/\1/')
curl -s -H 'Accept: text/html' "$B/s/$SLUG" | grep -q "/s/$SLUG/f/$UID_/" && check "share page rewrites attachment URL" ok ok || check "share page rewrites attachment URL" ok missing
check "share serves attachment publicly" "PNGDATA-1234567" "$(curl -s "$B/s/$SLUG/f/$UID_/pic.png")"
check "share never serves other drive files" 404 "$(code "$B/s/$SLUG/f/000000000000000000000000/x")"

# 19. built-in backup into /筆記備份/ (on by default)
CF=$(curl -s -b "$JAR" "$B/api/backups/configs")
echo "$CF" | grep -q '"type":"drive"' && check "drive backup config exists by default" ok ok || check "drive backup config exists by default" ok "bad:$CF"
BK=$(curl -s -b "$JAR" -X POST "$B/api/backups/run-drive")
echo "$BK" | grep -q '"path":"/筆記備份/inkvault-backup-' && check "back up now -> /筆記備份/" ok ok || check "back up now -> /筆記備份/" ok "bad:$BK"
BL=$(curl -s $A "$B/api/drive/list?path=%2F%E7%AD%86%E8%A8%98%E5%82%99%E4%BB%BD")
echo "$BL" | grep -q 'inkvault-backup-' && check "backup visible in drive" ok ok || check "backup visible in drive" ok "bad:$BL"

# 20. failed Basic attempts are rate-limited like the login form (run last: locks this client IP)
IP=198.51.100.77
i=0; while [ $i -lt 8 ]; do code -X PROPFIND -u "$U:bad$i" -H "cf-connecting-ip: $IP" "$B/dav/" > /dev/null; i=$((i+1)); done
check "locked after 8 failed Basic attempts (429)" 429 "$(code -X PROPFIND $A -H "cf-connecting-ip: $IP" "$B/dav/")"

rm -rf "$T"
echo ""
echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
