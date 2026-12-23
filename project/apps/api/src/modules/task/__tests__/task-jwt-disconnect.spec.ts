// CaseController -> ocr.service pdf-poppler'i yükleme anında ister; paket Linux'ta process.exit(1) çağırır ve bütün
// manifesti düşürür. PDF çevirimi bu testin kapsamı dışında; beklentiler değişmez.
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in unit tests"); } }));

import "reflect-metadata";
import { UnauthorizedException } from "@nestjs/common";
import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import { CaseController } from "../../case/case.controller";
import { Prisma } from "@prisma/client";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { TaskController } from "../task.controller";

const dbError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError("connection", { code, clientVersion: "test" });

function check(handler: keyof TaskController, method = "GET") {
  return new JwtAuthGuard().canActivate(
    new ExecutionContextHost([{ method }], TaskController, TaskController.prototype[handler]),
  );
}

describe("Task readback JWT disconnect", () => {
  const passport = () => jest.spyOn(Object.getPrototypeOf(JwtAuthGuard.prototype), "canActivate");
  afterEach(() => jest.restoreAllMocks());

  it.each(["findOne", "findHistory"] as const)("revalidates once for %s", async handler => {
    const auth = passport().mockRejectedValueOnce(dbError("P1017")).mockResolvedValueOnce(true);
    await expect(check(handler)).resolves.toBe(true);
    expect(auth).toHaveBeenCalledTimes(2);
  });

  it.each([dbError("P2002"), new UnauthorizedException()])("propagates second failure", async error => {
    const auth = passport().mockRejectedValueOnce(dbError("P1017")).mockRejectedValue(error);
    await expect(check("findOne")).rejects.toBe(error);
    expect(auth).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["findAll", "GET", dbError("P1017")],
    ["create", "POST", dbError("P1017")],
    ["findHistory", "POST", dbError("P1017")],
    ["findHistory", "GET", dbError("P2002")],
    ["findOne", "GET", new UnauthorizedException()],
    ["findOne", "GET", { code: "P1017" }],
  ] as const)("does not retry %s %s", async (handler, method, error) => {
    const auth = passport().mockRejectedValue(error);
    await expect(check(handler, method)).rejects.toBe(error);
    expect(auth).toHaveBeenCalledTimes(1);
  });

  it("revalidates case detail after multiple stale connections", async () => {
    const auth = passport().mockRejectedValueOnce(dbError("P1017")).mockRejectedValueOnce(dbError("P1017")).mockResolvedValueOnce(true);
    const context = new ExecutionContextHost([{ method: "GET" }], CaseController, CaseController.prototype.findOne);
    await expect(new JwtAuthGuard().canActivate(context)).resolves.toBe(true);
    expect(auth).toHaveBeenCalledTimes(3);
  });

  it.each([["P1001", 1], ["P1017", 6]] as const)("returns 503 for persistent %s", async (code, calls) => {
    const error = dbError(code);
    const auth = passport().mockRejectedValue(error);
    await expect(check("findHistory")).rejects.toMatchObject({ cause: error, status: 503 });
    expect(auth).toHaveBeenCalledTimes(calls);
  });

  it("does not start another validation after the time budget", async () => {
    jest.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(1001);
    const auth = passport().mockRejectedValue(dbError("P1017"));
    await expect(check("findOne")).rejects.toMatchObject({ status: 503 });
    expect(auth).toHaveBeenCalledTimes(1);
  });
});
