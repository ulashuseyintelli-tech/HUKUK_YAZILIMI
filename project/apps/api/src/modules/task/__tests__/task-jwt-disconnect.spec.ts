// CaseController -> ocr.service pdf-poppler'i yükleme anında ister; paket Linux'ta process.exit(1) çağırır ve bütün
// manifesti düşürür. PDF çevirimi bu testin kapsamı dışında; beklentiler değişmez.
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in unit tests"); } }));

import "reflect-metadata";
import { INestApplication, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { F03ReadGuard } from "@/common/f03-read.guard";
import { AuthService } from "../../auth/auth.service";
import { JwtStrategy } from "../../auth/strategies/jwt.strategy";
import { CaseService } from "../../case/case.service";
import { TaskService } from "../task.service";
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

  // Kapsam sınırı: yeniden deneme yalnız üç okuma ucundadır; yazma ve öteki uçlar bugünkü gibi tek denemede kalır.
  it("only the three read endpoints opt in", () => {
    const optedIn = [TaskController, CaseController].flatMap(controller =>
      Object.getOwnPropertyNames(controller.prototype)
        .filter(name => typeof (controller.prototype as never)[name] === "function")
        .filter(name => Reflect.getMetadataKeys((controller.prototype as never)[name])
          .some((key: unknown) => typeof key === "symbol" && key.description === "retryJwtRead"))
        .map(name => `${controller.name}.${name}`));
    expect(optedIn.sort()).toEqual(["CaseController.findOne", "TaskController.findHistory", "TaskController.findOne"]);
  });

  describe("gerçek JWT stratejisiyle HTTP", () => {
    const secret = randomUUID();
    const validateUser = jest.fn();
    const taskService = { findOneForActor: jest.fn(), findHistory: jest.fn(), findAll: jest.fn(), create: jest.fn() };
    const caseService = { findOneVisible: jest.fn() };
    const user = { id: "u1", tenantId: "t1", role: "USER" };
    let app: INestApplication;
    let token: string;

    beforeAll(async () => {
      // Denetleyicilerin öteki bağımlılıkları bu yolda çağrılmaz.
      const module = await Test.createTestingModule({
        imports: [PassportModule],
        controllers: [TaskController, CaseController],
        providers: [
          JwtStrategy,
          { provide: ConfigService, useValue: { get: () => secret } },
          { provide: AuthService, useValue: { validateUser } },
          { provide: TaskService, useValue: taskService },
          { provide: CaseService, useValue: caseService },
        ],
      }).useMocker(() => ({})).overrideGuard(F03ReadGuard).useValue({ canActivate: () => true }).compile();
      app = module.createNestApplication();
      app.useLogger(false);
      await app.listen(0, "127.0.0.1");
      token = new JwtService({ secret }).sign({ sub: "u1", tenantId: "t1" });
    });
    afterAll(() => app?.close());
    beforeEach(() => {
      validateUser.mockReset();
      for (const mock of [...Object.values(taskService), caseService.findOneVisible]) mock.mockReset().mockResolvedValue({ id: "x" });
    });
    const send = (method: "get" | "post", url: string) =>
      request(app.getHttpServer())[method](url).set("Authorization", `Bearer ${token}`);

    it.each(["/cases/c1", "/tasks/t1", "/tasks/t1/history"])("GET %s kopan bağlantıdan sonra 200 döner", async url => {
      validateUser.mockRejectedValueOnce(dbError("P1017")).mockResolvedValue(user);
      await send("get", url).expect(200);
      expect(validateUser).toHaveBeenCalledTimes(2);
    });

    it.each(["/cases/c1", "/tasks/t1", "/tasks/t1/history"])("GET %s bağlantı gelmezse 503 ve sabit ileti döner", async url => {
      validateUser.mockRejectedValue(dbError("P1017"));
      const res = await send("get", url).expect(503);
      expect(res.body.message).toBe("Veritabanına geçici olarak erişilemiyor.");
      expect(res.text).not.toMatch(/P1017|connection/);
      expect(validateUser).toHaveBeenCalledTimes(6);
      expect(caseService.findOneVisible).not.toHaveBeenCalled();
      expect(taskService.findOneForActor).not.toHaveBeenCalled();
      expect(taskService.findHistory).not.toHaveBeenCalled();
    });

    it.each([["post", "/tasks"], ["get", "/tasks"]] as const)("%s %s yeniden denenmez", async (method, url) => {
      validateUser.mockRejectedValue(dbError("P1017"));
      await send(method, url).expect(500);
      expect(validateUser).toHaveBeenCalledTimes(1);
      expect(taskService.create).not.toHaveBeenCalled();
      expect(taskService.findAll).not.toHaveBeenCalled();
    });

    it("yeniden denemede oturum geçersizse 401 döner", async () => {
      validateUser.mockRejectedValueOnce(dbError("P1017")).mockResolvedValue(null);
      await send("get", "/tasks/t1").expect(401);
      expect(taskService.findOneForActor).not.toHaveBeenCalled();
    });
  });
});
