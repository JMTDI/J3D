#!/bin/sh
FORGE=${J3D_FORGE:-$HOME/j3d-forge}
export PATH=$FORGE/bin:$PATH SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
cd $FORGE/freecad
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do pixi install --locked && break; echo "retry $i"; sleep 5; done
pixi run configure-release && CMAKE_BUILD_PARALLEL_LEVEL=3 pixi run build-release
