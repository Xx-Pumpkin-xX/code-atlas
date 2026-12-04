"""Core maths for the fixture project."""
import json
import numpy as np


def load_table(path):
    """Read a JSON table."""
    with open(path) as fh:
        return json.load(fh)


class Model:
    """A tiny model."""

    def fit(self, x):
        self.mean = float(np.mean(x))
        return self

    def save(self, out):
        np.save(out, np.array([self.mean]))
