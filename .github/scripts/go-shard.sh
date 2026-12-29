#!/usr/bin/env bash
# Prints the Go packages that belong to one backend-core shard.
#
# Usage, from the module root, with the package list on stdin:
#   go list ./... | go-shard.sh SHARD SHARDS
#
# Packages are handed out heaviest first, each to the shard with the least work
# so far, using the CI seconds in go-package-weights.txt (unlisted packages
# count 1). The result depends only on the package list and that file, so every
# shard computes the same split and each package lands in exactly one shard.
set -euo pipefail

shard=$1
shards=$2
weights="$(dirname "${BASH_SOURCE[0]}")/go-package-weights.txt"

awk -v shard="$shard" -v shards="$shards" -v weights="$weights" '
	BEGIN {
		while ((getline line < weights) > 0) {
			if (line ~ /^#/ || line == "") continue
			split(line, parts, " ")
			weight[parts[2]] = parts[1] + 0
		}
	}
	{
		suffix = $0
		sub(/^.*\/backend\//, "", suffix)
		count++
		package[count] = $0
		cost[count] = (suffix in weight) ? weight[suffix] : 1
	}
	END {
		# Insertion sort by cost, descending; ties keep the input order.
		for (i = 1; i <= count; i++) order[i] = i
		for (i = 2; i <= count; i++) {
			current = order[i]
			j = i - 1
			while (j >= 1 && cost[order[j]] < cost[current]) {
				order[j + 1] = order[j]
				j--
			}
			order[j + 1] = current
		}
		for (s = 0; s < shards; s++) load[s] = 0
		for (i = 1; i <= count; i++) {
			item = order[i]
			best = 0
			for (s = 1; s < shards; s++) if (load[s] < load[best]) best = s
			load[best] += cost[item]
			owner[item] = best
		}
		for (i = 1; i <= count; i++) if (owner[i] == shard) print package[i]
	}
'
