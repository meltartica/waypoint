import { useSelector, useDispatch } from "react-redux"
import { clearAuth } from "@/store/slices/authSlice"
import type { RootState } from "@/store"
import { LogOut } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"

export default function Settings() {
  const dispatch = useDispatch()
  const auth = useSelector((state: RootState) => state.auth)

  return (
    <div>
      <h2 className="text-2xl font-bold mb-6">Settings</h2>

      <div className="max-w-lg space-y-6">
        {/* API Configuration */}
        <Card>
          <CardHeader>
            <CardTitle>API Configuration</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">API URL</span>
              <span>{import.meta.env.VITE_API_URL ?? "/api"}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Status</span>
              <span className="text-green-500">
                {auth.isAuthenticated ? "Connected" : "Not connected"}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Account */}
        <Card>
          <CardHeader>
            <CardTitle>Account</CardTitle>
          </CardHeader>
          <CardContent>
            <Button
              variant="destructive"
              onClick={() => dispatch(clearAuth())}
            >
              <LogOut size={16} className="mr-2" />
              Sign Out
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
