#!/usr/bin/env python3
"""Write the small EVE Ref-shaped fixtures the tests read.

Run from anywhere: python3 make_fixtures.py. Output goes beside this file.
The data is synthetic; only the formats copy EVE Ref's files (checked
2026-12-11).
"""
import bz2
import io
import json
import os
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))


def write(name, data):
    with open(os.path.join(HERE, name), "wb") as f:
        f.write(data)


def tar_bytes(members, fmt=tarfile.USTAR_FORMAT):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=fmt) as t:
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mtime = 1765324800
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def kill(kid, time, system, victim, attackers):
    return json.dumps({
        "attackers": attackers,
        "killmail_id": kid,
        "killmail_time": time,
        "solar_system_id": system,
        "victim": victim,
        "killmail_hash": f"{kid:040x}"[-40:],
        "http_last_modified": "2026-12-10T10:00:00Z",
    }).encode()


# killmails-2026-12-09.tar.bz2: 4 kills of the day, 1 of the day before,
# 1 duplicate. Victim alliance 99000001 loses a Rifter (587) in Jita;
# corp 98000002 attacks in Amarr; a faction kill; a capsule.
kills = [
    ("killmails/1001.json", kill(1001, "2026-12-09T01:00:00Z", 30000142,
        {"character_id": 9001, "corporation_id": 98000001, "alliance_id": 99000001, "ship_type_id": 587, "damage_taken": 900},
        [{"character_id": 9101, "corporation_id": 98000002, "ship_type_id": 11198, "damage_done": 900, "final_blow": True, "security_status": 0.5}])),
    ("killmails/1002.json", kill(1002, "2026-12-09T02:00:00Z", 30002187,
        {"character_id": 9002, "corporation_id": 98000003, "ship_type_id": 670, "damage_taken": 100},
        [{"character_id": 9102, "corporation_id": 98000002, "alliance_id": 99000002, "ship_type_id": 587, "damage_done": 100, "final_blow": True, "security_status": -2.0}])),
    ("killmails/1003.json", kill(1003, "2026-12-09T03:00:00Z", 30000142,
        {"corporation_id": 1000125, "faction_id": 500004, "ship_type_id": 17703, "damage_taken": 50},
        [{"faction_id": 500001, "ship_type_id": 3756, "damage_done": 50, "final_blow": True, "security_status": 0}])),
    ("killmails/1004.json", kill(1004, "2026-12-09T23:59:59Z", 30045349,
        {"character_id": 9004, "corporation_id": 98000001, "alliance_id": 99000001, "ship_type_id": 670, "damage_taken": 10},
        [{"character_id": 9104, "corporation_id": 98000009, "ship_type_id": 587, "damage_done": 10, "final_blow": True, "security_status": 1.0}])),
    ("killmails/999.json", kill(999, "2026-12-08T22:00:00Z", 30000142,
        {"character_id": 9005, "corporation_id": 98000001, "alliance_id": 99000001, "ship_type_id": 587, "damage_taken": 5},
        [{"character_id": 9105, "corporation_id": 98000002, "ship_type_id": 587, "damage_done": 5, "final_blow": True, "security_status": 0}])),
]
kills.append(("killmails/dup/1001.json", kills[0][1]))  # a duplicate member
# Archives are in name order, which is not id order across a digit boundary:
# put the highest id first, so truncation must sort before it cuts.
kills.insert(0, kills.pop(3))
write("killmails-2026-12-09.tar.bz2", bz2.compress(tar_bytes(kills)))

# Tar variants for the tar reader: GNU long names and pax paths.
long = "killmails/" + "x" * 120 + "/2001.json"
write("gnu-long.tar", tar_bytes([(long, b"{}"), ("short.txt", b"hi")], tarfile.GNU_FORMAT))
write("pax-long.tar", tar_bytes([(long, b"{}")], tarfile.PAX_FORMAT))

# Market history with the 2026 column order (date in the middle).
rows = ["average,date,highest,lowest,order_count,volume,http_last_modified,region_id,type_id"]
for day in ("2026-12-08", "2026-12-09"):
    rows.append(f"5000000.5,{day},5100000.0,4900000.0,1200,5000,2026-12-10T11:06:24Z,10000002,44992")
    rows.append(f"3.9,{day},3.91,3.77,1495,6844793597,2026-12-10T11:06:24Z,10000002,34")
    rows.append(f"4.1,{day},4.2,4.0,50,1000,2026-12-10T11:06:24Z,10000043,34")
for day in ("2026-12-08", "2026-12-09"):
    write(f"market-history-{day}.csv.bz2",
          bz2.compress(("\n".join(r for r in rows if day in r or r.startswith("average")) + "\n").encode()))
# The 2016-2021 column order, without http_last_modified.
write("market-history-2017-03-01.csv.bz2", bz2.compress(
    b"date,region_id,type_id,average,highest,lowest,volume,order_count\n"
    b"2017-03-01,10000002,34,5.5,5.6,5.4,100,10\n"))

# Order book: 100,000 filler orders (so the snapshot is accepted) plus the
# orders the tests look for. Written as two bzip2 streams back to back, as
# parallel compressors do.
header = ("duration,is_buy_order,issued,location_id,min_volume,order_id,price,range,"
          "system_id,type_id,volume_remain,volume_total,http_last_modified,station_id,"
          "region_id,constellation_id")
special = [
    # Jita sells of PLEX 44992
    "90,false,2026-12-01T00:00:00Z,60003760,1,1,5200000.0,region,30000142,44992,10,10,2026-12-10T23:43:43Z,60003760,10000002,20000020",
    "90,false,2026-12-01T00:00:00Z,60003760,1,2,5300000.0,region,30000142,44992,90,100,2026-12-10T23:43:43Z,60003760,10000002,20000020",
    "90,false,2026-12-01T00:00:00Z,60003760,1,3,99000000.0,region,30000142,44992,1000,1000,2026-12-10T23:43:43Z,60003760,10000002,20000020",
    # Jita buys: one real, one junk far below the best bid
    "90,true,2026-12-01T00:00:00Z,60003760,1,4,5000000.0,station,30000142,44992,20,20,2026-12-10T23:43:43Z,60003760,10000002,20000020",
    "90,true,2026-12-01T00:00:00Z,60003760,1,5,1.0,station,30000142,44992,1000000,1000000,2026-12-10T23:43:43Z,60003760,10000002,20000020",
    # a structure market sell (no station_id)
    "30,false,2026-12-01T00:00:00Z,1035466617946,1,6,5500000.0,region,30002187,44992,5,5,2026-12-10T23:43:43Z,,10000043,20000322",
]
filler = [f"90,false,2026-12-01T00:00:00Z,60008494,1,{100 + i},{10 + i % 7}.0,region,30002187,{18 + i % 50},1,1,2026-12-10T23:43:43Z,60008494,10000043,20000322"
          for i in range(100_000)]
book = header + "\n" + "\n".join(special + filler) + "\n"
half = len(book) // 2
cut = book.index("\n", half) + 1
write("market-orders-2026-12-10_12-15-06.v3.csv.bz2",
      bz2.compress(book[:cut].encode()) + bz2.compress(book[cut:].encode()))
# A truncated snapshot: header plus the special rows only.
write("market-orders-2026-12-10_12-45-06.v3.csv.bz2",
      bz2.compress((header + "\n" + "\n".join(special) + "\n").encode()))

# Structures: latest (plain JSON) and a day snapshot (bzip2).
structures = {
    "1035466617946": {"name": "Amarr - Trade Hub", "owner_id": 98000001, "position": {"x": 1.0, "y": 2.0, "z": 3.0},
                      "solar_system_id": 30002187, "type_id": 35834, "structure_id": 1035466617946,
                      "is_gettable_structure": True, "is_public_structure": True, "is_market_structure": True,
                      "first_seen": "2024-03-27T00:00:00Z", "constellation_id": 20000322, "region_id": 10000043},
    "1021011818054": {"name": "Perimeter - Cartography", "owner_id": 98000002, "solar_system_id": 30000144,
                      "type_id": 35832, "structure_id": 1021011818054, "region_id": 10000002},
    "1099999999999": {"structure_id": 1099999999999, "is_gettable_structure": False, "region_id": 10000002},
}
# Filler in an unused region: the behavior rejects a snapshot with fewer
# than 100 structures as empty or truncated.
for i in range(120):
    sid = 1100000000000 + i
    structures[str(sid)] = {"structure_id": sid, "is_gettable_structure": False, "region_id": 10000099}
write("structures-latest.v2.json", json.dumps(structures).encode())
write("structures-2026-12-10_00-41-07.v2.json.bz2", bz2.compress(json.dumps(structures).encode()))

# System activity: two hours of kills and jumps.
for hour in ("00", "01"):
    write(f"system-kills-2026-12-09_{hour}-44-05.json.bz2", bz2.compress(json.dumps([
        {"npc_kills": 100, "pod_kills": 1, "ship_kills": 2, "system_id": 30000142},
        {"npc_kills": 300, "pod_kills": 0, "ship_kills": 0, "system_id": 30004600},
    ]).encode()))
    write(f"system-jumps-2026-12-09_{hour}-44-05.json.bz2", bz2.compress(json.dumps([
        {"ship_jumps": 2000, "system_id": 30000142},
        {"ship_jumps": 50, "system_id": 30002187},
    ]).encode()))

# Public contracts: titles with a comma, doubled quotes and a newline.
contracts = (
    "collateral,contract_id,date_expired,date_issued,days_to_complete,end_location_id,issuer_corporation_id,"
    "issuer_id,price,reward,start_location_id,title,type,volume,http_last_modified,region_id,station_id,system_id,"
    "constellation_id,for_corporation,buyout\n"
    "0.0,500,2026-12-20T00:00:00Z,2026-12-01T00:00:00Z,0,60003760,98000001,9001,5000000.0,0.0,60003760,"
    "\"PLEX, cheap\",item_exchange,0.01,2026-12-11T08:00:00Z,10000002,60003760,30000142,20000020,,\n"
    "0.0,501,2026-12-20T00:00:00Z,2026-12-01T00:00:00Z,0,60003760,98000002,9002,100.0,0.0,60003760,"
    "\"say \"\"hi\"\"\nsecond line\",auction,10.0,2026-12-11T08:00:00Z,10000002,60003760,30000142,20000020,false,900.0\n"
    "1000000.0,502,2026-12-20T00:00:00Z,2026-12-01T00:00:00Z,3,60008494,98000003,9003,0.0,5000000.0,60003760,"
    ",courier,1000.0,2026-12-11T08:00:00Z,10000002,60003760,30000142,20000020,,\n"
    "0.0,503,2026-12-20T00:00:00Z,2026-12-01T00:00:00Z,0,60008494,98000001,9001,7.0,0.0,60008494,"
    "123,item_exchange,1.0,2026-12-11T08:00:00Z,10000043,60008494,30002187,20000322,,\n"
)
# Filler in an unused region (fewer than 100 contracts is rejected as empty).
contracts += "".join(
    f"0.0,{900000 + i},2026-12-20T00:00:00Z,2026-12-01T00:00:00Z,0,60000001,98000099,9099,1.0,0.0,60000001,"
    f",item_exchange,1.0,2026-12-11T08:00:00Z,10000099,60000001,30000001,20000001,,\n"
    for i in range(120)
)
items = (
    "is_blueprint_copy,is_included,item_id,material_efficiency,quantity,record_id,runs,time_efficiency,type_id,"
    "http_last_modified,contract_id\n"
    "\"\",true,7001,,1,1,,,44992,2026-12-11T08:00:00Z,500\n"
    "\"\",true,7002,,3,2,,,34,2026-12-11T08:00:00Z,500\n"
    "\"\",true,7003,,1,3,,,47804,2026-12-11T08:00:00Z,501\n"
    "\"\",true,7004,,1,4,,,44992,2026-12-11T08:00:00Z,503\n"
)
dynamic = ("created_by,mutator_type_id,source_type_id,item_id,contract_id,http_last_modified\n"
           "9002,47778,400,7003,501,2026-12-11T08:00:00Z\n")
attrs = ("attribute_id,value,contract_id,item_id,http_last_modified\n"
         "4,0.5,501,7003,2026-12-11T08:00:00Z\n20,12.25,501,7003,2026-12-11T08:00:00Z\n")
bids = ("amount,bid_id,date_bid,http_last_modified,contract_id\n"
        "500.0,1,2026-12-02T00:00:00Z,2026-12-11T08:00:00Z,501\n"
        "700.0,2,2026-12-03T00:00:00Z,2026-12-11T08:00:00Z,501\n")
meta = json.dumps({"datasource": "tranquility", "scrape_start": "2026-12-11T08:30:05Z",
                   "scrape_end": "2026-12-11T08:30:42Z"})
write("public-contracts-latest.v2.tar.bz2", bz2.compress(tar_bytes([
    ("meta.json", meta.encode()),
    ("contracts.csv", contracts.encode()),
    ("contract_items.csv", items.encode()),
    ("contract_bids.csv", bids.encode()),
    ("contract_dynamic_items.csv", dynamic.encode()),
    ("contract_dynamic_items_dogma_attributes.csv", attrs.encode()),
])))
print("fixtures written to", HERE)

# An empty public-contracts snapshot: headers only.
write("public-contracts-empty.v2.tar.bz2", bz2.compress(tar_bytes([
    ("meta.json", meta.encode()),
    ("contracts.csv", contracts.split("\n", 1)[0].encode() + b"\n"),
    ("contract_items.csv", items.split("\n", 1)[0].encode() + b"\n"),
])))
