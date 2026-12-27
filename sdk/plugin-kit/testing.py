# SPDX-License-Identifier: MPL-2.0
"""For trusted, offline fixtures only. No plugin discovery or network on creation."""
from host.runtime import PluginHost


def create_test_host():
    return PluginHost()


createTestHost = create_test_host
