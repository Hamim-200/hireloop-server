// E2E setup for the part-4 payment flow. Creates a seeker with the free
// allowance used up, plus one more job to apply to.
import "dotenv/config"

const CLIENT = "http://localhost:3000"
const API = "http://localhost:5000"

const email = `part4.e2e.${Date.now()}@hireloop.dev`
const password = "password123"

const jsonHeaders = { "content-type": "application/json", origin: CLIENT }

const signup = await fetch(`${CLIENT}/api/auth/sign-up/email`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ name: "Part4 E2E", email, password, role: "seeker" }),
})
const signupBody = await signup.text()
console.log("signup:", signup.status, signupBody.slice(0, 120))

const login = await fetch(`${CLIENT}/api/auth/sign-in/email`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ email, password }),
})
const loginData = await login.json()
if (!loginData?.user?.id) {
  console.log("login failed:", login.status, JSON.stringify(loginData))
  process.exit(1)
}
const userId = loginData.user.id
console.log("user:", userId, "premium:", loginData.user.premium)

const cookies = (login.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";")[0])
  .join("; ")

const sessionProbe = await fetch(`${CLIENT}/api/checkout_sessions`, {
  method: "POST",
  headers: { Accept: "application/json", "content-type": "application/json", cookie: cookies },
  body: JSON.stringify({ returnTo: "/browse-jobs" }),
})
const probeBody = await sessionProbe.text()
console.log("checkout session probe:", sessionProbe.status, probeBody.slice(0, 200))

const jobs = []
for (let n = 1; n <= 3; n++) {
  const res = await fetch(`${API}/jobs`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      title: `Part4 E2E Role ${n}`,
      companyName: "E2E Payments Lab",
      category: "Engineering & Tech",
      jobType: "full-time",
      isRemote: false,
      location: "Berlin, Germany",
      deadline: "2026-12-31",
      minSalary: "60",
      maxSalary: "90",
      salaryFrequency: "per year",
      responsibilities: "Build APIs",
      requirements: "3+ years Node",
    }),
  })
  jobs.push((await res.json()).insertedId)
}

const apps = []
for (const jobId of jobs.slice(0, 2)) {
  const res = await fetch(`${API}/applications`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      jobId,
      applicantId: userId,
      email,
      jobTitle: "Part4 E2E Role",
      companyName: "E2E Payments Lab",
      jobType: "full-time",
      isRemote: false,
      location: "Berlin, Germany",
      minSalary: "60",
      maxSalary: "90",
      salaryFrequency: "per year",
      deadline: "2026-12-31",
      appliedAt: new Date().toISOString(),
      status: "applied",
      archived: false,
    }),
  })
  apps.push((await res.json()).insertedId)
}

const count = await (await fetch(`${API}/applications/count?applicantId=${userId}`)).json()
console.log("applications:", count)

console.log(
  "E2E_JSON " +
    JSON.stringify({ email, password, userId, jobs, apps, thirdJob: jobs[2] })
)
