import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { QueryClientProvider } from "@tanstack/react-query"

import App from "@/App"
import { ConfirmProvider } from "@/components/confirm"
import { PageBoundary } from "@/components/page-boundary"
import { PasswordPromptProvider } from "@/components/password-prompt"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ThemeProvider } from "@/hooks/use-theme"
import { queryClient } from "@/lib/api"
import { reloadWhenOutdated } from "@/lib/outdated"
import "@/index.css"

reloadWhenOutdated()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <ConfirmProvider>
            <PasswordPromptProvider>
              <PageBoundary>
                <App />
              </PageBoundary>
            </PasswordPromptProvider>
            <Toaster richColors position="bottom-right" />
          </ConfirmProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
)
