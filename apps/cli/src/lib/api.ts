import axios from "axios";

const API_URL = process.env.WAYPOINT_API_URL ?? "http://localhost:3001";

export function getApi(token?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return axios.create({ baseURL: API_URL, headers });
}
