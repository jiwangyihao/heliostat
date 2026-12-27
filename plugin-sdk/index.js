// SPDX-License-Identifier: MPL-2.0
export function isColabAuthPlugin(value) {
  return value?.id === "colab-auth" && value.capability === "compute.colab" &&
    value.apiVersion === 1 && typeof value.create === "function";
}
