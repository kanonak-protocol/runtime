#!/bin/sh
# The Jackson jars pom.xml names, each pinned by digest, put in the folder given. One already there is checked, not fetched.
set -eu
mkdir -p "$1"
while read -r jar digest; do
  file="$1/${jar##*/}"
  [ -f "$file" ] || curl -sSfL --retry 7 -o "$file" "https://repo1.maven.org/maven2/com/fasterxml/jackson/core/$jar"
  echo "$digest  $file" | sha256sum -c --quiet -
done <<JARS
jackson-core/2.22.4/jackson-core-2.22.4.jar 2d30c375cddea9657a1e1ef97547a2694b663b355facb4de53a097782b312d1a
jackson-databind/2.22.4/jackson-databind-2.22.4.jar d4cbf8947087f305869826801913abdc50735a1fab2074a1993e7bc67ca974a3
jackson-annotations/2.22/jackson-annotations-2.22.jar 21ddb598807d3a51a876704eb979d9296e1c6a6f47ab1826ff88c6d6a127a2d0
JARS
