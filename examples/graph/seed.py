"""Write a graph to try the example with: who sailed on which ship, whose it was and where it called.

    uv run python -m examples.graph.seed /tmp/graph

`nodes.lance` holds a row a node, `edges.lance` a row a relationship. Everyone and everything in it is made up, and every
value comes from one seed, so the tables are the same wherever they are written.
"""

from __future__ import annotations

import argparse
import random
from itertools import product
from pathlib import Path
from typing import Final

import lance
import pyarrow as pa


GIVEN: Final = ("Ada", "Bror", "Cilla", "Didrik", "Ebba", "Folke", "Greta", "Harald", "Inga", "Jarl", "Karin", "Loke", "Maja", "Nils", "Olga", "Per")
FAMILY: Final = ("Alm", "Berg", "Dahl", "Ek", "Falk", "Gren", "Holm", "Ljung", "Moberg", "Nord", "Palm", "Quist", "Roos", "Sund", "Thorn", "Vik")
SHIP: Final = ("Gull", "Heron", "Northern Star", "Petrel", "Sea Holly", "Swallow", "Tern", "Three Brothers", "Vega", "Wanderer")
HARBOUR: Final = (
    "Amberwick", "Birch Sound", "Cold Haven", "Drift Bay", "East Skerry", "Fallow Ness", "Grey Harbour", "Heather Point",
    "Inner Holm", "Juniper Quay", "Kelp Strand", "Long Reach", "Mill Cove", "Nether Pier", "Outer Rock", "Pine Landing",
)  # fmt: skip
OWNER: Final = ("Amber Line", "Brothers Dahl", "Coastal Freight", "Drift Bay Shipping", "Eastern Packet", "Fallow & Sons", "Grey Line", "Holm Traders")
POSTS: Final = ("captain", "mate", "cook", "stoker", "carpenter", "deckhand")
PEOPLE: Final = 240


def write(folder: Path) -> None:
    rng = random.Random(20261226)  # noqa: S311 (made-up values, not a secret)
    nodes: list[tuple[str, str]] = []

    def add(kind: str, names: list[str]) -> range:
        nodes.extend((name, kind) for name in names)
        return range(len(nodes) - len(names), len(nodes))

    harbours = add("HARBOUR", list(HARBOUR))
    owners = add("COMPANY", list(OWNER))
    ships = add("SHIP", [f"{name} {number}" for number in ("I", "II", "III") for name in SHIP])
    people = add("PERSON", rng.sample([f"{given} {family}" for given, family in product(GIVEN, FAMILY)], PEOPLE))

    # An edge a pair and a type; the harbours and ships named first are the busier ones.
    edges: dict[tuple[int, int, str], tuple[str, int]] = {}
    for ship in ships:
        edges[rng.choice(owners), ship, "OWNS"] = ("", 1)
        for harbour in rng.sample(harbours, rng.randint(2, 6), counts=[len(harbours) - i for i in range(len(harbours))]):
            calls = rng.randint(1, 40)
            edges[ship, harbour, "CALLED_AT"] = (f"{calls} calls from {(year := rng.randint(1880, 1920))} to {year + rng.randint(1, 15)}", calls)
    for person in people:
        edges[person, rng.choice(harbours), "BORN_IN"] = ("", 1)
        for ship in rng.sample(ships, rng.randint(1, 3)):
            years = rng.randint(1, 9)
            edges[person, ship, "SERVED_ON"] = (f"{rng.choice(POSTS)} for {years} {'year' if years == 1 else 'years'}", years)
        if rng.random() < 0.3 and (other := rng.choice(people)) != person:
            letters = rng.randint(1, 12)
            edges[person, other, "WROTE_TO"] = (f"{letters} {'letter' if letters == 1 else 'letters'}", letters)

    folder.mkdir(parents=True, exist_ok=True)
    tables = {
        "nodes": pa.table({"id": list(range(len(nodes))), "name": [name for name, _ in nodes], "type": [kind for _, kind in nodes]}),
        "edges": pa.table(
            {
                "source": [source for source, _, _ in edges],
                "target": [target for _, target, _ in edges],
                "type": [kind for _, _, kind in edges],
                "description": [said for said, _ in edges.values()],
                "weight": [weight for _, weight in edges.values()],
            }
        ),
    }
    for name, table in tables.items():
        lance.write_dataset(table, folder / f"{name}.lance", mode="overwrite")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Write a graph to try the example with.")
    parser.add_argument("folder", type=Path)
    write(parser.parse_args().folder)
