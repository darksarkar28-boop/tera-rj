export function serviceBase(variable: string, fallback = ''): string {
  return process.env[variable]?.trim().replace(/\/+$/, '') || fallback
}

export function serviceInstances(variable: string, defaults: string[]): string[] {
  const base = serviceBase(variable)
  return base ? [base] : defaults
}

export function apiskuUrl(route: string, hostedRoute = route): string {
  const localBase = serviceBase('APISKU_API_URL')
  return localBase
    ? localBase + '/api/d/' + route
    : 'https://api.siputzx.my.id/api/d/' + hostedRoute
}
