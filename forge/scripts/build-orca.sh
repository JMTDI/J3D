#!/bin/bash
FORGE=${J3D_FORGE:-$HOME/j3d-forge}
cd $FORGE/orca
export ORCA_DOCKER_BASE_IMAGE=j3d-ubuntu-ca DOCKER_BUILDKIT=0
nice -n 10 ./build_linux.sh -g -d -s -r -j2
