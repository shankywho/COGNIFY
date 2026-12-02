import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma } from "../../config/db";
import { RegisterInput, LoginInput } from "./auth.schema";
import crypto from "crypto";
import {env} from "../../config/env";
import { creditLedgerService } from "../billing/creditLedger.service";
import { DEMO_WORKFLOWS } from "./demoWorkflow";

const JWT_SECRET = env.JWT_SECRET;

export const SIGNUP_CREDITS = Number(process.env.SIGNUP_CREDITS || 1000);
export const GUEST_CREDITS = Number(process.env.GUEST_CREDITS || 300);
export const GUEST_EMAIL_DOMAIN = "guest.cognify.local";

/** Creates the default workspace and FREE subscription, then grants starter credits. */
async function provisionAccount(userId: string, credits: number) {
    const workspace = await prisma.workspace.create({
        data: {
            name: "Personal Work",
            description: "Your default workspace for AI operations and file indexation.",
            user_id: userId,
        },
    });

    await prisma.subscription.create({
        data: {
            user_id: userId,
            plan: "FREE",
            token_limit: 1000,
        },
    });

    await creditLedgerService.addCredit(workspace.id, credits, `signup-credits-${workspace.id}`);
    return workspace;
}

export const authService = {
    async register(data: RegisterInput){
        const {email, password, name} = data;

        const exiting = await prisma.user.findUnique({
            where: {email},
        });

        if(exiting){
            throw new Error("User already exists");
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await prisma.user.create({
            data: {
                email,
                password_hash: hashedPassword,
                name,
            },
        });

        await provisionAccount(user.id, SIGNUP_CREDITS);

        const token = jwt.sign({ userId: user.id }, JWT_SECRET, {
            expiresIn: "7d",
        });
        

        return {
            user: {
                id: user.id,
                email: user.email,
                name: user.name,
            },
            token,
        };
    },

    async login(data: LoginInput){
        const {email, password} = data;

        const user = await prisma.user.findUnique({
            where: {email},
        });

        if(!user){
            throw new Error("Invalid credentials");
        }

        let isMatch = false;
        if (user.password_hash.startsWith("$2a$") || user.password_hash.startsWith("$2b$") || user.password_hash.startsWith("$2y$")) {
            isMatch = await bcrypt.compare(password, user.password_hash);
        } else {
            isMatch = (password === user.password_hash);
        }

        if(!isMatch){
            throw new Error("Invalid credentials");
        }

        const token = jwt.sign({ userId: user.id}, JWT_SECRET,{
            expiresIn: "7d",
        });

        return {
            user: {
                id: user.id,
                email: user.email,
                name: user.name,
            },
            token,
        };
    },

    /**
     * Throwaway demo account: random credentials nobody knows, sample workflows,
     * a small credit cap, and a token that expires in 24h.
     */
    async createGuest(){
        const suffix = crypto.randomUUID();
        const user = await prisma.user.create({
            data: {
                email: `guest-${suffix}@${GUEST_EMAIL_DOMAIN}`,
                password_hash: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
                name: "Guest",
            },
        });

        const workspace = await provisionAccount(user.id, GUEST_CREDITS);

        // The workflow list is newest first, so create in reverse display order.
        let workflowId = "";
        for (const demo of [...DEMO_WORKFLOWS].reverse()) {
            const workflow = await prisma.workflow.create({
                data: { ...demo, workspace_id: workspace.id, user_id: user.id },
            });
            workflowId = workflow.id;
        }

        const token = jwt.sign({ userId: user.id, guest: true }, JWT_SECRET, {
            expiresIn: "24h",
        });

        return {
            user: { id: user.id, email: user.email, name: user.name, guest: true },
            workspaceId: workspace.id,
            workflowId,
            token,
        };
    },
};
